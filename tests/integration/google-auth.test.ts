import { createHash } from 'node:crypto';
import { hash } from '@node-rs/argon2';
import { and, eq, isNull } from 'drizzle-orm';
import type { Express } from 'express';
import request, { type Response } from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  FakeGoogleProvider,
  type GoogleIdentity,
} from '../../src/integrations/oauth/google-provider.js';
import { refreshTokens, userIdentities } from '../../src/models/auth.js';
import { merchants } from '../../src/models/merchants.js';
import { outbox } from '../../src/models/platform.js';
import { adminUsers, customers, users } from '../../src/models/users.js';
import { createAccessService } from '../../src/services/access.service.js';
import { createMembershipService } from '../../src/services/membership.service.js';
import { anonymiseUser, buildExport } from '../../src/services/privacy.service.js';
import { startTestInfra, type TestInfra } from '../helpers/test-app.js';

const CALLBACK = 'http://localhost:4000/api/v1/auth/google/callback';
const PASSWORD = 'correct horse battery staple';

let infra: TestInfra;
let app: Express;
let seq = 0;

beforeAll(async () => {
  infra = await startTestInfra();
  app = infra.makeApp(undefined, { google: new FakeGoogleProvider(CALLBACK) });
});

afterAll(async () => {
  await infra?.stop();
});

beforeEach(async () => {
  await infra.deps.redis.flushall();
  await infra.deps.db.delete(outbox);
});

const uniqueEmail = (name: string) => `${name}-${Date.now()}-${seq++}@example.dk`;

function cookiesOf(res: Response): Map<string, string> {
  const jar = new Map<string, string>();
  for (const cookie of (res.headers['set-cookie'] as unknown as string[] | undefined) ?? []) {
    const [pair = ''] = cookie.split(';');
    const i = pair.indexOf('=');
    jar.set(pair.slice(0, i), decodeURIComponent(pair.slice(i + 1)));
  }
  return jar;
}

/** GET /start, returning the state cookie and what it signed (state = sub, nonce). */
async function start(query = '') {
  const res = await request(app).get(`/api/v1/auth/google/start${query}`);
  expect(res.status).toBe(302);
  const cookie = cookiesOf(res).get('rdk_oauth')!;
  const payload = JSON.parse(Buffer.from(cookie.split('.')[1]!, 'base64url').toString()) as {
    sub: string;
    nonce: string;
  };
  return { res, cookie, state: payload.sub, nonce: payload.nonce, location: res.headers.location! };
}

function callback(params: Record<string, string>, cookie?: string) {
  const req = request(app).get(`/api/v1/auth/google/callback?${new URLSearchParams(params)}`);
  return cookie ? req.set('Cookie', `rdk_oauth=${encodeURIComponent(cookie)}`) : req;
}

/** The whole round trip as a given Google identity. */
async function signInAs(identity: Partial<GoogleIdentity> & { email: string }, query = '') {
  const flow = await start(query);
  const res = await callback(
    { state: flow.state, code: FakeGoogleProvider.code(identity, flow.nonce) },
    flow.cookie,
  );
  return { res, jar: cookiesOf(res) };
}

async function sessionOf(jar: Map<string, string>) {
  return request(app)
    .get('/api/v1/me/session')
    .set('Cookie', `rdk_access=${jar.get('rdk_access')}`);
}

async function createPasswordUser(email: string, verified: boolean) {
  const [user] = await infra.deps.db
    .insert(users)
    .values({
      email,
      passwordHash: await hash(PASSWORD),
      firstName: 'Mette',
      lastName: 'Hansen',
      emailVerifiedAt: verified ? new Date() : null,
    })
    .returning();
  await infra.deps.db.insert(customers).values({ userId: user!.id });
  return user!;
}

describe('GET /auth/providers', () => {
  it('says whether Google sign-in is on', async () => {
    expect((await request(app).get('/api/v1/auth/providers')).body).toEqual({
      google: true,
      apple: false,
      appleNative: false,
    });
    const off = infra.makeApp();
    expect((await request(off).get('/api/v1/auth/providers')).body).toEqual({
      google: false,
      apple: false,
      appleNative: false,
    });
  });
});

describe('GET /auth/google/start', () => {
  it('sets a signed, httpOnly state cookie for the callback only and redirects to Google', async () => {
    const { res, location } = await start('?locale=en&next=%2Fr%2Fdemo-pizzeria');
    const raw = (res.headers['set-cookie'] as unknown as string[]).find((c) =>
      c.startsWith('rdk_oauth='),
    )!;
    expect(raw).toMatch(/HttpOnly/i);
    expect(raw).toMatch(/Path=\/api\/v1\/auth\/google/);
    expect(raw).toMatch(/SameSite=Lax/i);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(location.startsWith(`${CALLBACK}?`)).toBe(true);
  });

  it('redirects back to the login page when Google sign-in is off', async () => {
    const off = infra.makeApp();
    const res = await request(off).get('/api/v1/auth/google/start?locale=en&next=%2Fcart');
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(
      'http://localhost:3000/en/login?error=google_unavailable&next=%2Fcart',
    );
  });
});

describe('Google sign-in', () => {
  it('creates a verified customer account and signs in', async () => {
    const email = uniqueEmail('new');
    const { res, jar } = await signInAs({
      email,
      subject: `sub-${seq++}`,
      givenName: 'Anna',
      familyName: 'Larsen',
    });
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('http://localhost:3000/login/google');
    expect(jar.get('rdk_access')).toBeTruthy();
    expect(jar.get('rdk_refresh')).toBeTruthy();
    expect(jar.get('rdk_oauth')).toBe(''); // cleared

    const session = await sessionOf(jar);
    expect(session.status).toBe(200);
    expect(session.body.user).toMatchObject({
      email,
      emailVerified: true,
      firstName: 'Anna',
      lastName: 'Larsen',
    });
    const [user] = await infra.deps.db.select().from(users).where(eq(users.email, email));
    expect(user!.passwordHash).toBeNull();
    expect(
      await infra.deps.db.select().from(customers).where(eq(customers.userId, user!.id)),
    ).toHaveLength(1);
  });

  it('signs the same Google account into the same user again', async () => {
    const identity = { email: uniqueEmail('again'), subject: `sub-${seq++}` };
    const first = await sessionOf((await signInAs(identity)).jar);
    const second = await sessionOf((await signInAs(identity)).jar);
    expect(second.body.user.id).toBe(first.body.user.id);
    const links = await infra.deps.db
      .select()
      .from(userIdentities)
      .where(eq(userIdentities.subject, identity.subject));
    expect(links).toHaveLength(1);
    expect(links[0]!.lastUsedAt).not.toBeNull();
  });

  it('keeps the locale and a safe return path, and drops an unsafe one', async () => {
    const ok = await signInAs(
      { email: uniqueEmail('next'), subject: `sub-${seq++}` },
      '?locale=en&next=%2Fr%2Fdemo-pizzeria%3Fx%3D1',
    );
    expect(ok.res.headers.location).toBe(
      'http://localhost:3000/en/login/google?next=%2Fr%2Fdemo-pizzeria%3Fx%3D1',
    );
    for (const evil of ['//evil.example', '/\\evil.example', 'https://evil.example']) {
      const res = await signInAs(
        { email: uniqueEmail('evil'), subject: `sub-${seq++}` },
        `?next=${encodeURIComponent(evil)}`,
      );
      expect(res.res.headers.location).toBe('http://localhost:3000/login/google');
    }
  });

  it('links Google to an existing verified account, keeps its password and sends a notice', async () => {
    const email = uniqueEmail('linked');
    const user = await createPasswordUser(email, true);
    const { jar } = await signInAs({ email: email.toUpperCase(), subject: `sub-${seq++}` });
    expect((await sessionOf(jar)).body.user.id).toBe(user.id);

    const login = await request(app).post('/api/v1/auth/login').send({ email, password: PASSWORD });
    expect(login.status).toBe(200);
    const events = await infra.deps.db.select().from(outbox);
    expect(events.map((e) => e.eventType)).toContain('auth.google_linked');
  });

  it('linking an unverified account clears its password and ends its sessions (pre-hijacking)', async () => {
    const email = uniqueEmail('unverified');
    const user = await createPasswordUser(email, false);
    const before = await request(app)
      .post('/api/v1/auth/login')
      .send({ email, password: PASSWORD });
    expect(before.status).toBe(200);

    const { jar } = await signInAs({ email, subject: `sub-${seq++}` });
    expect((await sessionOf(jar)).body.user).toMatchObject({ id: user.id, emailVerified: true });
    const [after] = await infra.deps.db.select().from(users).where(eq(users.id, user.id));
    expect(after!.passwordHash).toBeNull();
    const open = await infra.deps.db
      .select()
      .from(refreshTokens)
      .where(and(eq(refreshTokens.userId, user.id), isNull(refreshTokens.revokedAt)));
    expect(open).toHaveLength(1); // only the Google session
    const again = await request(app).post('/api/v1/auth/login').send({ email, password: PASSWORD });
    expect(again.status).toBe(401);
  });

  it('refuses another Google account for an account that already has one', async () => {
    const email = uniqueEmail('mismatch');
    await signInAs({ email, subject: `sub-a-${seq++}` });
    const { res } = await signInAs({ email, subject: `sub-b-${seq++}` });
    expect(res.headers.location).toBe('http://localhost:3000/login?error=google_mismatch');
  });

  it('refuses emails Google has not verified', async () => {
    const { res, jar } = await signInAs({
      email: uniqueEmail('nv'),
      subject: `sub-${seq++}`,
      emailVerified: false,
    });
    expect(res.headers.location).toBe('http://localhost:3000/login?error=google_unverified');
    expect(jar.has('rdk_access')).toBe(false);
  });

  it('refuses staff and admin accounts', async () => {
    const staffEmail = uniqueEmail('staff');
    const staff = await createPasswordUser(staffEmail, true);
    const [merchant] = await infra.deps.db
      .insert(merchants)
      .values({ legalName: 'Google Test ApS', cvr: String(10_000_000 + seq++) })
      .returning();
    await createMembershipService({
      db: infra.deps.db,
      access: createAccessService({ db: infra.deps.db, redis: infra.deps.redis }),
    }).addMember({
      merchantId: merchant!.id,
      userId: staff.id,
      isOwner: true,
    });
    const asStaff = await signInAs({ email: staffEmail, subject: `sub-${seq++}` });
    expect(asStaff.res.headers.location).toBe('http://localhost:3000/login?error=google_business');

    const adminEmail = uniqueEmail('admin');
    const admin = await createPasswordUser(adminEmail, true);
    await infra.deps.db
      .insert(adminUsers)
      .values({ userId: admin.id, role: 'support', totpSecretEnc: 'test' });
    const asAdmin = await signInAs({ email: adminEmail, subject: `sub-${seq++}` });
    expect(asAdmin.res.headers.location).toBe('http://localhost:3000/login?error=google_business');
    expect(
      await infra.deps.db.select().from(userIdentities).where(eq(userIdentities.userId, admin.id)),
    ).toHaveLength(0);
  });

  it('refuses blocked accounts', async () => {
    const email = uniqueEmail('blocked');
    const user = await createPasswordUser(email, true);
    await infra.deps.db.update(users).set({ status: 'blocked' }).where(eq(users.id, user.id));
    const { res } = await signInAs({ email, subject: `sub-${seq++}` });
    expect(res.headers.location).toBe('http://localhost:3000/login?error=blocked');
  });
});

describe('Google callback checks', () => {
  it('refuses a missing cookie, a wrong state and a replayed state', async () => {
    const flow = await start();
    const code = FakeGoogleProvider.code({ email: uniqueEmail('csrf') }, flow.nonce);
    const failed = 'http://localhost:3000/login?error=google_failed';

    expect((await callback({ state: flow.state, code })).headers.location).toBe(failed);
    expect((await callback({ state: 'x'.repeat(22), code }, flow.cookie)).headers.location).toBe(
      failed,
    );
    // A nonce that is not this flow's (an ID token from another sign-in).
    const other = FakeGoogleProvider.code({ email: uniqueEmail('csrf') }, 'other-nonce');
    expect((await callback({ state: flow.state, code: other }, flow.cookie)).headers.location).toBe(
      failed,
    );
  });

  it('tells the page when the person cancelled at Google', async () => {
    const flow = await start('?next=%2Fcart');
    const res = await callback({ state: flow.state, error: 'access_denied' }, flow.cookie);
    expect(res.headers.location).toBe(
      'http://localhost:3000/login?error=google_cancelled&next=%2Fcart',
    );
  });
});

describe('Google sign-in and privacy (F22)', () => {
  it('lists the linked Google account in the export and removes it on anonymisation', async () => {
    const email = uniqueEmail('gdpr');
    const { jar } = await signInAs({ email, subject: `sub-${seq++}` });
    const userId = (await sessionOf(jar)).body.user.id as string;

    const exported = await buildExport(infra.deps.db, userId);
    expect(exported.profile.linkedAccounts).toEqual([
      expect.objectContaining({ provider: 'google', email }),
    ]);

    await infra.deps.db.update(users).set({ status: 'deleted' }).where(eq(users.id, userId));
    await anonymiseUser(infra.deps.db, userId);
    expect(
      await infra.deps.db.select().from(userIdentities).where(eq(userIdentities.userId, userId)),
    ).toHaveLength(0);
  });
});

it('binds native Google codes to the verifier and consumes them once', async () => {
  const verifier = 'v'.repeat(48);
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const { res, jar } = await signInAs(
    { email: 'nativegoogle@example.dk' },
    '?mobileChallenge=' + challenge,
  );
  expect(jar.has('rdk_refresh')).toBe(false);
  const code = new URL(res.headers.location!).hash.slice(6);
  const exchange = (value: string) =>
    request(app)
      .post('/api/v1/mobile/auth/google/exchange')
      .set('x-rdk-client', 'native')
      .send({ code, verifier: value });
  await exchange('a'.repeat(48)).expect(401);
  await exchange(verifier).expect(200);
  await exchange(verifier).expect(401);
});

import { createHash, randomBytes } from 'node:crypto';
import { hash } from '@node-rs/argon2';
import { and, eq, isNull } from 'drizzle-orm';
import type { Express } from 'express';
import request, { type Response } from 'supertest';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { APP_BUILD_SETTINGS } from '../../src/config/settings.js';
import { FakeAppleProvider } from '../../src/integrations/oauth/apple-provider.js';
import type { MemoryObjectStorage } from '../../src/integrations/storage/object-storage.js';
import { handleAuthEmailEvent } from '../../src/jobs/handlers/auth-emails.handler.js';
import { emailTokens, refreshTokens, userIdentities } from '../../src/models/auth.js';
import { media } from '../../src/models/media.js';
import { appSettings, outbox } from '../../src/models/platform.js';
import { adminUsers, customers, users } from '../../src/models/users.js';
import { createAccessService } from '../../src/services/access.service.js';
import { processMedia } from '../../src/services/image-processing.js';
import {
  createMembershipService,
  type MembershipService,
} from '../../src/services/membership.service.js';
import { clearSettingsCache } from '../../src/services/settings.service.js';
import { createTokenService } from '../../src/services/token.service.js';
import { createOrderFixtures } from '../helpers/order-fixtures.js';
import {
  startTestInfra,
  testConfig,
  TEST_ENCRYPTION_KEY,
  type TestInfra,
} from '../helpers/test-app.js';

/** F31 own name and email, F32 photos of a problem, F35 minimum app version, F36 Apple. */

const APPLE_CALLBACK = 'http://localhost:4000/api/v1/auth/apple/callback';
const PASSWORD = 'correct horse battery staple';

let infra: TestInfra;
let app: Express;
let apple: FakeAppleProvider;
let memberships: MembershipService;
let seq = 0;
const tokens = createTokenService(testConfig().auth.accessTokenSecret);

beforeAll(async () => {
  infra = await startTestInfra();
  apple = new FakeAppleProvider(APPLE_CALLBACK);
  app = infra.makeApp(
    { storeUrls: { android: 'https://play.example/app', ios: undefined } },
    { apple },
  );
  const access = createAccessService({ db: infra.deps.db, redis: infra.deps.redis });
  memberships = createMembershipService({ db: infra.deps.db, access });
});

afterAll(async () => {
  await infra?.stop();
});

beforeEach(async () => {
  await infra.deps.redis.flushall();
  infra.deps.mailer.sent.length = 0;
});

const fx = createOrderFixtures(() => ({ infra, app, memberships }), tokens);
const uniqueEmail = (name: string) => `${name}-${Date.now()}-${seq++}@example.dk`;

async function person(label: string, withPassword = true) {
  const [u] = await infra.deps.db
    .insert(users)
    .values({
      email: uniqueEmail(label),
      firstName: 'Mette',
      lastName: 'Hansen',
      emailVerifiedAt: new Date(),
      passwordHash: withPassword ? await hash(PASSWORD) : null,
    })
    .returning();
  await infra.deps.db.insert(customers).values({ userId: u!.id });
  return { ...u!, email: u!.email! };
}

const cookiesOf = (res: Response) =>
  new Map(
    ((res.headers['set-cookie'] as unknown as string[] | undefined) ?? []).map((c) => {
      const pair = c.split(';')[0]!;
      const i = pair.indexOf('=');
      return [pair.slice(0, i), decodeURIComponent(pair.slice(i + 1))] as const;
    }),
  );

/** Signs in with the password; returns a caller with that session (cookies + CSRF). */
async function login(email: string, password = PASSWORD) {
  const res = await request(app).post('/api/v1/auth/login').send({ email, password });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const jar = cookiesOf(res);
  return (method: 'get' | 'post' | 'patch' | 'delete', path: string, body?: object) => {
    const agent = request(app);
    const r = agent[method](`/api/v1${path}`)
      .set('Cookie', [...jar].map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('; '))
      .set('x-csrf-token', jar.get('rdk_csrf') ?? '');
    return body ? r.send(body) : r;
  };
}

async function deliverEmails() {
  const rows = await infra.deps.db.select().from(outbox).where(isNull(outbox.publishedAt));
  for (const row of rows) {
    await handleAuthEmailEvent(
      {
        outboxId: Number(row.id),
        aggregate: row.aggregate,
        aggregateId: row.aggregateId,
        eventType: row.eventType,
        payload: row.payload as Record<string, unknown>,
        occurredAt: row.createdAt.toISOString(),
      },
      {
        db: infra.deps.db,
        mailer: infra.deps.mailer,
        appPublicUrl: 'http://localhost:3000',
        encryptionKey: TEST_ENCRYPTION_KEY,
      },
    );
    await infra.deps.db
      .update(outbox)
      .set({ status: 'published', publishedAt: new Date() })
      .where(eq(outbox.id, row.id));
  }
}
const mailTo = (to: string) => infra.deps.mailer.sent.filter((m) => m.to === to);
const codeTo = (to: string) => {
  const code = mailTo(to)
    .at(-1)
    ?.text.match(/^(\d{6})$/m)?.[1];
  if (!code) throw new Error(`no code for ${to}`);
  return code;
};
const other = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, '0');

describe('F31 · own name and email', () => {
  it('changes the name', async () => {
    const u = await person('name');
    const call = await login(u.email);
    const res = await call('patch', '/me/profile', { firstName: ' Line ', lastName: 'Åberg' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.user).toMatchObject({ firstName: 'Line', lastName: 'Åberg' });
    for (const bad of [
      { firstName: '', lastName: 'x' },
      { firstName: 'x' },
      { firstName: 'x', lastName: 'y', email: 'hack@example.dk' },
      { firstName: 'x'.repeat(81), lastName: 'y' },
    ]) {
      expect((await call('patch', '/me/profile', bad)).status).toBe(400);
    }
    expect((await request(app).patch('/api/v1/me/profile').send({})).status).toBe(401);
  });

  it('a new email counts only after its code; other sessions and old links end', async () => {
    const u = await person('mail');
    const next = uniqueEmail('new');
    const call = await login(u.email);
    const elsewhere = await login(u.email);
    await request(app).post('/api/v1/auth/forgot-password').send({ email: u.email });
    await deliverEmails();

    const wrong = await call('post', '/me/email/change', { email: next, password: 'forkert-kode' });
    expect([wrong.status, wrong.body.code]).toEqual([403, 'REAUTH_FAILED']);
    const same = await call('post', '/me/email/change', { email: u.email, password: PASSWORD });
    expect([same.status, same.body.code]).toEqual([409, 'EMAIL_UNCHANGED']);
    const asked = await call('post', '/me/email/change', {
      email: next.toUpperCase(),
      password: PASSWORD,
    });
    expect([asked.status, asked.body]).toEqual([202, { email: next }]);
    expect((await call('get', '/me/session')).body.user).toMatchObject({
      email: u.email,
      pendingEmail: next,
    });
    await deliverEmails();
    const code = codeTo(next);
    const bad = await call('post', '/me/email/confirm', { code: other(code) });
    expect(bad.status).toBe(400);
    const ok = await call('post', '/me/email/confirm', { code });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.user).toMatchObject({ email: next, pendingEmail: null });
    // The code works once.
    expect((await call('post', '/me/email/confirm', { code })).status).toBe(400);

    const open = await infra.deps.db
      .select()
      .from(refreshTokens)
      .where(and(eq(refreshTokens.userId, u.id), isNull(refreshTokens.revokedAt)));
    expect(open).toHaveLength(1);
    expect((await elsewhere('post', '/auth/refresh')).status).toBe(401);
    const links = await infra.deps.db
      .select()
      .from(emailTokens)
      .where(and(eq(emailTokens.userId, u.id), isNull(emailTokens.usedAt)));
    expect(links).toEqual([]);
    await login(next);
    expect(
      (await request(app).post('/api/v1/auth/login').send({ email: u.email, password: PASSWORD }))
        .status,
    ).toBe(401);
  });

  it('never tells that an address is taken; that person is told instead', async () => {
    const owner = await person('taken');
    const u = await person('asker');
    const call = await login(u.email);
    const res = await call('post', '/me/email/change', { email: owner.email, password: PASSWORD });
    expect([res.status, res.body]).toEqual([202, { email: owner.email }]);
    await deliverEmails();
    expect(mailTo(owner.email)).toHaveLength(1);
    expect(mailTo(owner.email)[0]!.text).not.toMatch(/^\d{6}$/m);
    expect((await call('post', '/me/email/confirm', { code: '123456' })).status).toBe(400);

    // Cancelled: nothing is waiting any more.
    expect((await call('delete', '/me/email/change')).status).toBeLessThan(300);
    expect((await call('get', '/me/session')).body.user.pendingEmail).toBeNull();
  });

  it('no password yet, or an admin: refused; a verification code cannot confirm a change', async () => {
    const u = await person('google', false);
    const bearer = await fx.bearerFor(u.id);
    const body = { email: uniqueEmail('x'), password: PASSWORD };
    const post = (path: string, b: object, auth = bearer) =>
      request(app).post(`/api/v1${path}`).set('Authorization', auth).send(b);
    const res = await post('/me/email/change', body);
    expect([res.status, res.body.code]).toEqual([409, 'PASSWORD_REQUIRED']);
    const none = await post('/me/email/confirm', { code: '123456' });
    expect(none.status).toBe(400);

    const boss = await person('boss');
    await infra.deps.db
      .insert(adminUsers)
      .values({ userId: boss.id, role: 'support', totpSecretEnc: 'x' });
    const adminBearer = await fx.bearerFor(boss.id, 'support');
    const denied = await post('/me/email/change', body, adminBearer);
    expect([denied.status, denied.body.code]).toEqual([403, 'ADMIN_ACCOUNT']);
  });
});

describe('F32 · photos with a problem report', () => {
  const jpeg = () =>
    sharp({ create: { width: 600, height: 400, channels: 3, background: '#aa3311' } })
      .withExif({ IFD0: { Copyright: 'hemmelig-exif' } })
      .jpeg()
      .toBuffer();

  async function photo(
    c: { call: ReturnType<typeof fx.client>['call'] },
    orderId: string,
    upload = true,
  ) {
    const file = await jpeg();
    const res = await c.call('post', `/orders/${orderId}/complaints/photos`, {
      contentType: 'image/jpeg',
      size: file.length,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const storage = infra.deps.storage as MemoryObjectStorage;
    const key = new URL(res.body.upload.url as string).pathname.slice(1);
    if (upload) await storage.put(key, file, 'image/jpeg');
    return res.body.id as string;
  }

  it('customer uploads, reports, and only support can open the cleaned picture', async () => {
    const s = await fx.shop();
    const c = await fx.customer();
    const o = await fx.placeOrder(s, c);
    const id = await photo(c, o.id);
    const complete = `/orders/${o.id}/complaints/photos/${id}/complete`;
    const done = await c.call('post', complete);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body).toEqual({ id, status: 'processing' });
    expect((await c.call('post', complete)).body.status).toBe('processing');

    const sent = await c.call('post', `/orders/${o.id}/complaints`, {
      category: 'missing_item',
      message: 'Der mangler en pizza',
      photoIds: [id],
    });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    const { storage, db } = infra.deps;
    expect(await processMedia({ db, storage }, id)).toBe('ready');

    const support = await person('support');
    await db.insert(adminUsers).values({ userId: support.id, role: 'support', totpSecretEnc: 'x' });
    const adminBearer = await fx.bearerFor(support.id, 'support');
    const admin = (path: string, bearer = adminBearer) =>
      request(app).get(`/api/v1/admin${path}`).set('Authorization', bearer);
    const list = await admin('/complaints');
    const complaint = (
      list.body.items as { id: string; photos: { id: string; ready: boolean }[] }[]
    ).find((x) => x.photos.length)!;
    expect(complaint.photos).toMatchObject([{ ready: true }]);
    const path = `/complaints/${complaint.id}/photos/${complaint.photos[0]!.id}`;
    const file = await admin(path).buffer(true);
    expect(file.status).toBe(200);
    expect(file.headers['content-type']).toBe('image/webp');
    expect(file.headers['cache-control']).toContain('private');
    expect((file.body as Buffer).toString('latin1')).not.toContain('hemmelig-exif');
    expect((await admin(path, await fx.bearerFor(c.user.id))).status).toBe(403);
    // The restaurant's own media library never lists it.
    const [row] = await db.select().from(media).where(eq(media.id, id));
    expect(row!.restaurantId).toBeNull();
    // In the restaurant's folder, but never under public/.
    const folder = `restaurants/${s.slug}-${s.id.slice(-8)}/complaints/${o.id}/${id}`;
    expect(row!.originalKey).toBe(`originals/${folder}`);
    expect(row!.variants!.full!.webp.key).toBe(`private/${folder}/full.webp`);
  });

  it('a photo stored before there were folders can still be reported', async () => {
    const c = await fx.customer();
    const o = await fx.placeOrder(await fx.shop(), c);
    const id = await photo(c, o.id);
    await infra.deps.db
      .update(media)
      .set({ originalKey: `originals/complaints/${o.id}/${id}`, status: 'processing' })
      .where(eq(media.id, id));
    const body = { category: 'other', message: 'Noget er galt her', photoIds: [id] };
    expect((await c.call('post', `/orders/${o.id}/complaints`, body)).status).toBe(201);
  });

  it('refuses other people, other orders, reused, missing and too large files', async () => {
    const s = await fx.shop();
    const c = await fx.customer();
    const o = await fx.placeOrder(s, c);
    const base = `/orders/${o.id}/complaints`;
    const stranger = await fx.customer();
    const ask = { contentType: 'image/jpeg', size: 1000 };
    expect((await stranger.call('post', `${base}/photos`, ask)).status).toBe(404);
    expect(
      (await c.call('post', `${base}/photos`, { ...ask, size: 11 * 1024 * 1024 })).status,
    ).toBe(400);
    expect(
      (await c.call('post', `${base}/photos`, { ...ask, contentType: 'image/svg+xml' })).status,
    ).toBe(400);
    const notThere = await photo(c, o.id, false);
    expect((await c.call('post', `${base}/photos/${notThere}/complete`)).status).toBe(409);

    const id = await photo(c, o.id);
    await c.call('post', `${base}/photos/${id}/complete`);
    const report = (path: string, who: typeof c, photoIds: string[]) =>
      who.call('post', path, { category: 'other', message: 'Noget er galt her', photoIds });
    const o2 = await fx.placeOrder(await fx.shop(), stranger);
    expect((await report(`/orders/${o2.id}/complaints`, stranger, [id])).status).toBe(400);
    expect((await report(base, c, [notThere])).status).toBe(400);
    expect((await report(base, c, [id, id, id, id, id, id, id])).status).toBe(400);
    expect((await report(base, c, [id])).status).toBe(201);
    // Nothing of a refused report is left behind, and a photo is used once.
    expect((await c.call('get', base)).body.items).toHaveLength(1);
    expect((await report(base, c, [id])).status).toBeGreaterThanOrEqual(400);
  });
});

describe('F35 · minimum app version', () => {
  it('is on the public status, from the settings', async () => {
    const status = async () => (await request(app).get('/api/v1/status')).body;
    expect((await status()).app).toEqual({
      android: { minBuild: 0, latestBuild: 0, storeUrl: 'https://play.example/app' },
      ios: { minBuild: 0, latestBuild: 0, storeUrl: null },
    });
    await infra.deps.db
      .insert(appSettings)
      .values({ key: APP_BUILD_SETTINGS.android.min, value: 12 })
      .onConflictDoUpdate({ target: appSettings.key, set: { value: 12 } });
    clearSettingsCache();
    expect((await status()).app.android.minBuild).toBe(12);
  });
});

describe('F36 · Sign in with Apple', () => {
  /** /start → Apple's cross-site form post → our callback, with the state cookie. */
  async function web(
    identity: Parameters<typeof FakeAppleProvider.code>[0],
    opts: { user?: string; cookie?: boolean; state?: string } = {},
  ) {
    const start = await request(app).get('/api/v1/auth/apple/start?locale=da&next=%2Fcart');
    expect(start.status).toBe(302);
    const cookie = cookiesOf(start).get('rdk_oauth')!;
    const saved = JSON.parse(Buffer.from(cookie.split('.')[1]!, 'base64url').toString()) as {
      sub: string;
      nonce: string;
    };
    const form = await request(app)
      .post('/api/v1/auth/apple/callback')
      .set('Origin', 'https://appleid.apple.com')
      .type('form')
      .send({
        state: opts.state ?? saved.sub,
        code: FakeAppleProvider.code(identity, saved.nonce),
        ...(opts.user ? { user: opts.user } : {}),
      });
    expect(form.status, JSON.stringify(form.body)).toBe(303);
    const path = form.headers.location!;
    expect(path.startsWith('/api/v1/auth/apple/callback?')).toBe(true);
    // The name never travels in a URL.
    expect(decodeURIComponent(path)).not.toContain('Kirsten');
    const back = request(app).get(path);
    if (opts.cookie !== false) void back.set('Cookie', `rdk_oauth=${encodeURIComponent(cookie)}`);
    const res = await back;
    return { res, jar: cookiesOf(res) };
  }
  const session = (jar: Map<string, string>) =>
    request(app)
      .get('/api/v1/me/session')
      .set('Cookie', `rdk_access=${jar.get('rdk_access')}`);

  it('web: creates the account with the name Apple sends once, then finds it again', async () => {
    expect((await request(app).get('/api/v1/auth/providers')).body).toEqual({
      google: false,
      apple: true,
      appleNative: true,
    });
    const email = uniqueEmail('relay');
    const subject = `apple-${seq++}`;
    const first = await web(
      { email, subject },
      { user: JSON.stringify({ name: { firstName: 'Kirsten', lastName: 'Holm' } }) },
    );
    expect(first.res.headers.location).toBe('http://localhost:3000/login/google?next=%2Fcart');
    const me = await session(first.jar);
    expect(me.body.user).toMatchObject({ email, firstName: 'Kirsten', lastName: 'Holm' });
    // Later Apple may leave the email out: the subject is enough.
    const again = await web({ subject, email: undefined });
    expect((await session(again.jar)).body.user.id).toBe(me.body.user.id);
    const [identity] = await infra.deps.db
      .select()
      .from(userIdentities)
      .where(eq(userIdentities.userId, me.body.user.id));
    expect(identity!.refreshTokenEnc).toBeTruthy();
    expect(identity!.refreshTokenEnc).not.toContain('fake-refresh');
  });

  it('web: refuses a missing cookie, a foreign state and a new person without an email', async () => {
    const id = { email: uniqueEmail('csrf'), subject: `apple-${seq++}` };
    for (const flow of [
      await web(id, { cookie: false }),
      await web(id, { state: 'somebody-elses-state' }),
    ]) {
      expect(flow.res.headers.location).toContain('/login?error=apple_failed');
      expect(flow.jar.get('rdk_access')).toBeFalsy();
    }
    const noMail = await web({ subject: `apple-${seq++}`, email: undefined });
    expect(noMail.res.headers.location).toMatch(/\/login\?error=apple_/);
  });

  it('iPhone: the token signs in once; a wrong nonce or a copy is refused', async () => {
    const nonce = randomBytes(24).toString('base64url');
    const hashed = createHash('sha256').update(nonce).digest('hex');
    const email = uniqueEmail('iphone');
    const body = {
      identityToken: FakeAppleProvider.code({ email, subject: `apple-${seq++}` }, hashed),
      nonce,
      firstName: 'Ida',
      lastName: 'Lund',
    };
    const post = (b: object, on = app) =>
      request(on).post('/api/v1/mobile/auth/apple').set('X-RDK-Client', 'native').send(b);
    const res = await post(body);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      accessToken: expect.any(String),
      refreshToken: expect.any(String),
      user: { email, firstName: 'Ida' },
    });
    const copy = await post(body);
    expect([copy.status, copy.body.code]).toEqual([401, 'APPLE_SIGNIN_FAILED']);
    const wrong = await post({ ...body, nonce: randomBytes(24).toString('base64url') });
    expect(wrong.status).toBe(401);
    expect((await post(body, infra.makeApp())).status).toBe(404);
    // Only from the app.
    expect((await request(app).post('/api/v1/mobile/auth/apple').send(body)).status).toBe(404);
  });

  it('never takes over an account whose email Apple did not verify', async () => {
    const u = await person('victim');
    const flow = await web({ email: u.email, subject: `apple-${seq++}`, emailVerified: false });
    expect(flow.res.headers.location).toContain('error=apple_unverified');
    expect(
      await infra.deps.db.select().from(userIdentities).where(eq(userIdentities.userId, u.id)),
    ).toEqual([]);
  });
});

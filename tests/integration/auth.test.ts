import { vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { nativeTickets } from '../../src/models/mobile.js';
import { nativeTargets, sendNative, checkReceipts } from '../../src/services/native.service.js';
import { desc, eq, isNull } from 'drizzle-orm';
import type { Express } from 'express';
import request, { type Response } from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { hash } from '@node-rs/argon2';
import { handleAuthEmailEvent } from '../../src/jobs/handlers/auth-emails.handler.js';
import { MemoryMailer } from '../../src/integrations/email/mailer.js';
import { otpCodes, refreshTokens } from '../../src/models/auth.js';
import { outbox } from '../../src/models/platform.js';
import { adminUsers, users } from '../../src/models/users.js';
import { encrypt, sha256 } from '../../src/utils/crypto.js';
import { generateTotpSecret, timeStep, totpCode } from '../../src/utils/totp.js';
import {
  startTestInfra,
  TEST_ENCRYPTION_KEY,
  testConfig,
  type TestInfra,
} from '../helpers/test-app.js';

let infra: TestInfra;
let app: Express;
const mailer = new MemoryMailer();

const PASSWORD = 'correct horse battery staple';

beforeAll(async () => {
  infra = await startTestInfra();
  app = infra.makeApp();
});

afterAll(async () => {
  await infra?.stop();
});

beforeEach(async () => {
  // Every test comes from 127.0.0.1: start each with fresh rate-limit counters and outbox.
  await infra.deps.redis.flushall();
  await infra.deps.db.delete(outbox);
  mailer.sent.length = 0;
  infra.deps.sms.sent.length = 0;
});

/** Minimal cookie jar that also echoes the CSRF cookie, like the Next.js app will. */
class Client {
  readonly cookies = new Map<string, string>();

  constructor(private readonly target: Express) {}

  private header() {
    return [...this.cookies].map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('; ');
  }

  private store(res: Response) {
    const raw = res.headers['set-cookie'] as unknown as string[] | undefined;
    for (const cookie of raw ?? []) {
      const [pair = ''] = cookie.split(';');
      const index = pair.indexOf('=');
      const name = pair.slice(0, index);
      const value = decodeURIComponent(pair.slice(index + 1));
      if (!value || cookie.includes('Expires=Thu, 01 Jan 1970')) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    return res;
  }

  async post(path: string, body?: object, { csrf = true } = {}) {
    let req = request(this.target).post(path);
    if (this.cookies.size) req = req.set('Cookie', this.header());
    const token = this.cookies.get('rdk_csrf');
    if (csrf && token) req = req.set('x-csrf-token', token);
    return this.store(await (body ? req.send(body) : req));
  }

  async get(path: string) {
    let req = request(this.target).get(path);
    if (this.cookies.size) req = req.set('Cookie', this.header());
    return this.store(await req);
  }
}

/** Runs the pending outbox events through the email handler, like the worker does. */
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
        mailer,
        appPublicUrl: 'http://localhost:3000',
        encryptionKey: TEST_ENCRYPTION_KEY,
      },
    );
    await infra.deps.db
      .update(outbox)
      .set({ status: 'published', publishedAt: new Date() }) // as the relay marks it (F30)
      .where(eq(outbox.id, row.id));
  }
}

function tokenFromLastEmail(to: string) {
  const email = [...mailer.sent].reverse().find((m) => m.to === to);
  const match = email?.text.match(/token=([^\s&]+)/);
  if (!match?.[1]) throw new Error(`no token email for ${to}`);
  return decodeURIComponent(match[1]);
}

function codeFromLastEmail(to: string) {
  const email = [...mailer.sent].reverse().find((m) => m.to === to);
  const match = email?.text.match(/^(\d{6})$/m);
  if (!match?.[1]) throw new Error(`no code email for ${to}`);
  return match[1];
}

/** A wrong code that is never the real one. */
const otherCode = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, '0');

let counter = 0;
const uniqueEmail = () => `user${Date.now()}${counter++}@example.dk`;

async function registerVerified(email = uniqueEmail()) {
  const client = new Client(app);
  const res = await client.post('/api/v1/auth/register', {
    email,
    password: PASSWORD,
    firstName: 'Anna',
    lastName: 'Jensen',
  });
  expect(res.status).toBe(202);
  await deliverEmails();
  const verify = await client.post('/api/v1/auth/verify-email', {
    token: tokenFromLastEmail(email),
  });
  expect(verify.status).toBe(204);
  return email;
}

async function loggedIn(email?: string) {
  const address = email ?? (await registerVerified());
  const client = new Client(app);
  const res = await client.post('/api/v1/auth/login', { email: address, password: PASSWORD });
  expect(res.status).toBe(200);
  return { client, email: address, body: res.body as { user: { id: string } } };
}

describe('registration and email verification', () => {
  it('registers, emails a link, verifies the email', async () => {
    const email = uniqueEmail();
    const client = new Client(app);
    const res = await client.post('/api/v1/auth/register', {
      email: email.toUpperCase(),
      password: PASSWORD,
      firstName: 'Anna',
      lastName: 'Jensen',
    });
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ status: 'check_your_email' });

    await deliverEmails();
    expect(mailer.sent).toHaveLength(1);
    expect(mailer.sent[0]!.to).toBe(email);
    expect(mailer.sent[0]!.text).toContain('http://localhost:3000/verify?token=');

    const token = tokenFromLastEmail(email);
    expect((await client.post('/api/v1/auth/verify-email', { token })).status).toBe(204);
    // Single use.
    const again = await client.post('/api/v1/auth/verify-email', { token });
    expect(again.status).toBe(400);
    expect(again.body.code).toBe('TOKEN_INVALID');

    const login = await client.post('/api/v1/auth/login', { email, password: PASSWORD });
    expect(login.body.user.emailVerified).toBe(true);
  });

  it('answers the same for an existing email and warns the owner instead', async () => {
    const email = await registerVerified();
    mailer.sent.length = 0;
    const res = await new Client(app).post('/api/v1/auth/register', {
      email,
      password: 'another long password 1',
      firstName: 'Mallory',
      lastName: 'X',
    });
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ status: 'check_your_email' });
    await deliverEmails();
    expect(mailer.sent).toHaveLength(1);
    expect(mailer.sent[0]!.text).toContain('/reset?token=');
  });

  it('rejects weak passwords with a reason', async () => {
    const res = await new Client(app).post('/api/v1/auth/register', {
      email: uniqueEmail(),
      password: 'password123',
      firstName: 'A',
      lastName: 'B',
    });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'WEAK_PASSWORD', reason: 'TOO_COMMON' });
  });
});

describe('email verification by code, and resending the email', () => {
  async function registered(locale: 'da' | 'en' = 'da') {
    const email = uniqueEmail();
    const client = new Client(app);
    const res = await client.post('/api/v1/auth/register', {
      email,
      password: PASSWORD,
      firstName: 'Bo',
      lastName: 'Holm',
      locale,
    });
    expect(res.status).toBe(202);
    await deliverEmails();
    return { email, client };
  }

  it('the email carries a link and a 6-digit code; the code verifies once and closes the link', async () => {
    const { email, client } = await registered('en');
    const sent = mailer.sent.find((m) => m.to === email)!;
    const code = codeFromLastEmail(email);
    expect(sent.subject).toBe(`${code} is your Restaurant DK code`);
    expect(sent.text).toContain('it works for 30 minutes');
    const [row] = await infra.deps.db
      .select()
      .from(otpCodes)
      .where(eq(otpCodes.purpose, 'verify_email'))
      .orderBy(desc(otpCodes.createdAt))
      .limit(1);
    expect(row).toMatchObject({ phoneE164: null });
    // Stored as a hash (a random hash may well contain the six digits, so no `not.toContain`).
    expect(row!.codeHash).toMatch(/^[0-9a-f]{64}$/);

    // Address is case-insensitive, like sign-in.
    const ok = await client.post('/api/v1/auth/verify-email/code', {
      email: email.toUpperCase(),
      code,
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(204);
    const again = await client.post('/api/v1/auth/verify-email/code', { email, code });
    expect(again.body.code).toBe('OTP_EXPIRED');
    const link = await client.post('/api/v1/auth/verify-email', {
      token: tokenFromLastEmail(email),
    });
    expect(link.body.code).toBe('TOKEN_INVALID');
    const login = await client.post('/api/v1/auth/login', { email, password: PASSWORD });
    expect(login.body.user.emailVerified).toBe(true);
  });

  it('wrong codes count down and end the code; unknown addresses look like an expired code', async () => {
    const { email, client } = await registered();
    const code = codeFromLastEmail(email);
    for (let left = 4; left >= 1; left--) {
      const res = await client.post('/api/v1/auth/verify-email/code', {
        email,
        code: otherCode(code),
      });
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ code: 'OTP_INVALID', attemptsLeft: left });
    }
    const fifth = await client.post('/api/v1/auth/verify-email/code', {
      email,
      code: otherCode(code),
    });
    expect(fifth.body.code).toBe('OTP_EXPIRED');
    // The right code no longer helps.
    expect((await client.post('/api/v1/auth/verify-email/code', { email, code })).body.code).toBe(
      'OTP_EXPIRED',
    );
    expect(
      (
        await client.post('/api/v1/auth/verify-email/code', {
          email: uniqueEmail(),
          code: '123456',
        })
      ).body.code,
    ).toBe('OTP_EXPIRED');
    expect(
      (await client.post('/api/v1/auth/verify-email/code', { email, code: '12345' })).status,
    ).toBe(400);
  });

  it('resend: same answer for every address, a new code replaces the old one', async () => {
    const { email, client } = await registered();
    const verified = await registerVerified();
    const first = codeFromLastEmail(email);
    mailer.sent.length = 0;

    for (const address of [email, verified, uniqueEmail()]) {
      const res = await new Client(app).post('/api/v1/auth/verify-email/resend', {
        email: address,
      });
      expect(res.status).toBe(202);
      expect(res.body).toEqual({ status: 'check_your_email' });
    }
    await deliverEmails();
    // Only the unverified account gets an email.
    expect(mailer.sent.map((m) => m.to)).toEqual([email]);
    const second = codeFromLastEmail(email);

    if (second !== first) {
      const old = await client.post('/api/v1/auth/verify-email/code', { email, code: first });
      expect(old.body.code).toBe('OTP_INVALID');
    }
    expect(
      (await client.post('/api/v1/auth/verify-email/code', { email, code: second })).status,
    ).toBe(204);
  });

  it('verifying by link closes the open code', async () => {
    const { email, client } = await registered();
    const code = codeFromLastEmail(email);
    expect(
      (
        await client.post('/api/v1/auth/verify-email', {
          token: tokenFromLastEmail(email),
        })
      ).status,
    ).toBe(204);
    expect((await client.post('/api/v1/auth/verify-email/code', { email, code })).body.code).toBe(
      'OTP_EXPIRED',
    );
    const [row] = await infra.deps.db
      .select()
      .from(otpCodes)
      .where(eq(otpCodes.purpose, 'verify_email'))
      .orderBy(desc(otpCodes.createdAt))
      .limit(1);
    expect(row!.consumedAt).toBeNull();
    expect(row!.expiresAt.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it('resend is limited to 3 per address per 15 minutes', async () => {
    const { email } = await registered();
    for (let i = 0; i < 3; i++) {
      expect(
        (await new Client(app).post('/api/v1/auth/verify-email/resend', { email })).status,
      ).toBe(202);
    }
    const limited = await new Client(app).post('/api/v1/auth/verify-email/resend', { email });
    expect(limited.status).toBe(429);
    // Another address is not affected.
    expect(
      (
        await new Client(app).post('/api/v1/auth/verify-email/resend', {
          email: uniqueEmail(),
        })
      ).status,
    ).toBe(202);
  });

  it('a phone code request cannot use the email purpose', async () => {
    const res = await new Client(app).post('/api/v1/auth/otp/request', {
      phone: '+4520123456',
      purpose: 'verify_email',
    });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_FAILED');
  });
});

describe('login and session', () => {
  it('sets httpOnly session cookies and returns the session', async () => {
    const email = await registerVerified();
    const res = await request(app).post('/api/v1/auth/login').send({ email, password: PASSWORD });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ user: { email, firstName: 'Anna' }, admin: null });

    const cookies = res.headers['set-cookie'] as unknown as string[];
    const access = cookies.find((c) => c.startsWith('rdk_access='))!;
    const refresh = cookies.find((c) => c.startsWith('rdk_refresh='))!;
    expect(access).toMatch(/HttpOnly/);
    expect(access).toMatch(/SameSite=Lax/);
    expect(refresh).toMatch(/Path=\/api\/v1\/auth/);
    expect(refresh).toMatch(/HttpOnly/);
    expect(cookies.find((c) => c.startsWith('rdk_csrf='))).not.toMatch(/HttpOnly/);
  });

  it('serves /me/session to a signed-in user only', async () => {
    expect((await request(app).get('/api/v1/me/session')).status).toBe(401);
    const { client, email } = await loggedIn();
    const res = await client.get('/api/v1/me/session');
    expect(res.status).toBe(200);
    expect(res.body.user.email).toBe(email);
  });

  it('accepts a Bearer access token (non-browser clients)', async () => {
    const { client } = await loggedIn();
    const token = client.cookies.get('rdk_access')!;
    const res = await request(app)
      .get('/api/v1/me/session')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
  });

  it('gives the same error for a wrong password and an unknown email', async () => {
    const email = await registerVerified();
    const wrong = await request(app)
      .post('/api/v1/auth/login')
      .send({ email, password: 'wrong password here' });
    const unknown = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: uniqueEmail(), password: PASSWORD });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body.code).toBe('INVALID_CREDENTIALS');
    expect(unknown.body.code).toBe('INVALID_CREDENTIALS');
    expect(wrong.body.detail).toBe(unknown.body.detail);
  });

  it('refuses blocked accounts', async () => {
    const email = await registerVerified();
    await infra.deps.db.update(users).set({ status: 'blocked' }).where(eq(users.email, email));
    const res = await request(app).post('/api/v1/auth/login').send({ email, password: PASSWORD });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('ACCOUNT_BLOCKED');
  });

  it('rate limits login attempts per email', async () => {
    const email = await registerVerified();
    for (let i = 0; i < 10; i++) {
      await request(app).post('/api/v1/auth/login').send({ email, password: 'wrong password!!' });
    }
    const res = await request(app).post('/api/v1/auth/login').send({ email, password: PASSWORD });
    expect(res.status).toBe(429);
  });
});

describe('CSRF', () => {
  it('rejects unsafe cookie-authenticated requests without the header', async () => {
    const { client } = await loggedIn();
    const res = await client.post('/api/v1/auth/logout-all', undefined, { csrf: false });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('CSRF_INVALID');

    const wrong = await request(app)
      .post('/api/v1/auth/logout-all')
      .set('Cookie', `rdk_access=${client.cookies.get('rdk_access')}; rdk_csrf=abc`)
      .set('x-csrf-token', 'xyz');
    expect(wrong.status).toBe(403);

    expect((await client.post('/api/v1/auth/logout-all')).status).toBe(204);
  });
});

describe('refresh tokens', () => {
  it('rotates the refresh token', async () => {
    const { client } = await loggedIn();
    const first = client.cookies.get('rdk_refresh');
    const res = await client.post('/api/v1/auth/refresh');
    expect(res.status).toBe(200);
    expect(client.cookies.get('rdk_refresh')).not.toBe(first);
    expect((await client.get('/api/v1/me/session')).status).toBe(200);
  });

  it('tolerates a parallel refresh within the grace window', async () => {
    const { client } = await loggedIn();
    const old = client.cookies.get('rdk_refresh')!;
    expect((await client.post('/api/v1/auth/refresh')).status).toBe(200);

    const tab2 = new Client(app);
    tab2.cookies.set('rdk_refresh', old);
    tab2.cookies.set('rdk_csrf', 'tab2');
    expect((await tab2.post('/api/v1/auth/refresh')).status).toBe(200);
  });

  it('revokes the whole family when an old token is reused after the grace window', async () => {
    const { client } = await loggedIn();
    const stolen = client.cookies.get('rdk_refresh')!;
    expect((await client.post('/api/v1/auth/refresh')).status).toBe(200);

    // Pretend the rotation happened 20 s ago.
    await infra.deps.db
      .update(refreshTokens)
      .set({ usedAt: new Date(Date.now() - 20_000) })
      .where(eq(refreshTokens.tokenHash, sha256(stolen)));

    const attacker = new Client(app);
    attacker.cookies.set('rdk_refresh', stolen);
    attacker.cookies.set('rdk_csrf', 'x');
    const reuse = await attacker.post('/api/v1/auth/refresh');
    expect(reuse.status).toBe(401);
    expect(reuse.body.code).toBe('TOKEN_REUSED');

    // The legitimate client's newest token is revoked too.
    const legit = await client.post('/api/v1/auth/refresh');
    expect(legit.status).toBe(401);
    expect(legit.body.code).toBe('SESSION_INVALID');
    expect(client.cookies.has('rdk_refresh')).toBe(false);
  });

  it('logout revokes the session; logout-all revokes every device', async () => {
    const email = await registerVerified();
    const a = await loggedIn(email);
    const b = await loggedIn(email);
    const c = await loggedIn(email);

    expect((await a.client.post('/api/v1/auth/logout')).status).toBe(204);
    expect(a.client.cookies.has('rdk_access')).toBe(false);
    a.client.cookies.set('rdk_refresh', 'x'.repeat(43));
    expect((await a.client.post('/api/v1/auth/refresh')).status).toBe(401);
    expect((await b.client.post('/api/v1/auth/refresh')).status).toBe(200);

    expect((await b.client.post('/api/v1/auth/logout-all')).status).toBe(204);
    expect((await c.client.post('/api/v1/auth/refresh')).status).toBe(401);
  });
});

describe('password reset', () => {
  it('resets the password once and logs out every session', async () => {
    const { client, email } = await loggedIn();
    const forgot = await new Client(app).post('/api/v1/auth/password/forgot', { email });
    expect(forgot.status).toBe(202);
    await deliverEmails();
    const token = tokenFromLastEmail(email);

    const anon = new Client(app);
    const newPassword = 'a brand new long password';
    expect(
      (await anon.post('/api/v1/auth/password/reset', { token, password: newPassword })).status,
    ).toBe(204);
    expect(
      (await anon.post('/api/v1/auth/password/reset', { token, password: newPassword })).status,
    ).toBe(400);

    expect((await client.post('/api/v1/auth/refresh')).status).toBe(401);
    expect(
      (await request(app).post('/api/v1/auth/login').send({ email, password: PASSWORD })).status,
    ).toBe(401);
    expect(
      (await request(app).post('/api/v1/auth/login').send({ email, password: newPassword })).status,
    ).toBe(200);
  });

  it('answers 202 for unknown emails without sending anything', async () => {
    const res = await new Client(app).post('/api/v1/auth/password/forgot', {
      email: uniqueEmail(),
    });
    expect(res.status).toBe(202);
    await deliverEmails();
    expect(mailer.sent).toHaveLength(0);
  });
});

describe('SMS codes', () => {
  const lastCode = () => {
    const text = infra.deps.sms.sent.at(-1)?.text ?? '';
    return /(\d{6})/.exec(text)?.[1] ?? '';
  };

  it('verifies a phone for a signed-in user', async () => {
    const { client } = await loggedIn();
    const unauth = await new Client(app).post('/api/v1/auth/otp/request', {
      phone: '20123401',
      purpose: 'verify_phone',
    });
    expect(unauth.status).toBe(401);

    const req = await client.post('/api/v1/auth/otp/request', {
      phone: '20 12 34 01',
      purpose: 'verify_phone',
    });
    expect(req.status).toBe(202);
    expect(req.body).toEqual({
      phone: '+4520123401',
      expiresInSeconds: 300,
      codeRequired: true,
    });
    expect(infra.deps.sms.sent.at(-1)!.text).toContain('Din kode');

    const res = await client.post('/api/v1/auth/otp/verify', {
      phone: '+4520123401',
      purpose: 'verify_phone',
      code: lastCode(),
    });
    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({ phone: '+4520123401', phoneVerified: true });
  });

  it('refuses a phone already verified on another account', async () => {
    const phone = '20123402';
    for (const [i, expected] of [200, 409].entries()) {
      const { client } = await loggedIn();
      await client.post('/api/v1/auth/otp/request', { phone, purpose: 'verify_phone' });
      const res = await client.post('/api/v1/auth/otp/verify', {
        phone,
        purpose: 'verify_phone',
        code: lastCode(),
      });
      expect(res.status, `account ${i}`).toBe(expected);
      if (expected === 409) expect(res.body.code).toBe('PHONE_IN_USE');
    }
  });

  it('issues a guest cookie for guest checkout', async () => {
    const guest = new Client(app);
    await guest.post('/api/v1/auth/otp/request', { phone: '20123403', purpose: 'guest_checkout' });
    const res = await guest.post('/api/v1/auth/otp/verify', {
      phone: '20123403',
      purpose: 'guest_checkout',
      code: lastCode(),
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ guest: { phone: '+4520123403' } });
    expect(guest.cookies.get('rdk_guest')).toBeTruthy();
  });

  it('DEV_SKIP_PHONE_OTP accepts numbers without a code (local development only)', async () => {
    const base = testConfig();
    const devApp = infra.makeApp({ auth: { ...base.auth, skipPhoneOtp: true } });
    const guest = new Client(devApp);
    const body = { phone: '20123499', purpose: 'guest_checkout' } as const;
    const sentBefore = infra.deps.sms.sent.length;
    const asked = await guest.post('/api/v1/auth/otp/request', body);
    expect(asked.status).toBe(202);
    expect(asked.body).toMatchObject({ phone: '+4520123499', codeRequired: false });
    expect(infra.deps.sms.sent.length).toBe(sentBefore);
    const done = await guest.post('/api/v1/auth/otp/verify', { ...body, code: '000000' });
    expect(done.body).toEqual({ guest: { phone: '+4520123499' } });
    expect(guest.cookies.get('rdk_guest')).toBeTruthy();
    // A number still has to be a real one.
    const wrong = await guest.post('/api/v1/auth/otp/request', { ...body, phone: '123' });
    expect(wrong.status).toBe(400);

    // The normal app refuses the same made-up code.
    const refused = await new Client(app).post('/api/v1/auth/otp/verify', {
      ...body,
      code: '000000',
    });
    expect(refused.body.code).toBe('OTP_EXPIRED');
  });

  it('counts wrong attempts and expires the code after 5', async () => {
    const guest = new Client(app);
    const body = { phone: '20123404', purpose: 'guest_checkout' } as const;
    await guest.post('/api/v1/auth/otp/request', body);
    const good = lastCode();
    const bad = good === '000000' ? '111111' : '000000';

    const first = await guest.post('/api/v1/auth/otp/verify', { ...body, code: bad });
    expect(first.status).toBe(400);
    expect(first.body).toMatchObject({ code: 'OTP_INVALID', attemptsLeft: 4 });
    for (let i = 0; i < 3; i++) await guest.post('/api/v1/auth/otp/verify', { ...body, code: bad });
    const fifth = await guest.post('/api/v1/auth/otp/verify', { ...body, code: bad });
    expect(fifth.body.code).toBe('OTP_EXPIRED');

    const tooLate = await guest.post('/api/v1/auth/otp/verify', { ...body, code: good });
    expect(tooLate.status).toBe(400);
    expect(tooLate.body.code).toBe('OTP_EXPIRED');
  });

  it('only the newest code is valid', async () => {
    const guest = new Client(app);
    const body = { phone: '20123405', purpose: 'guest_checkout' } as const;
    await guest.post('/api/v1/auth/otp/request', body);
    const older = lastCode();
    await guest.post('/api/v1/auth/otp/request', body);
    const newer = lastCode();
    if (older !== newer) {
      expect((await guest.post('/api/v1/auth/otp/verify', { ...body, code: older })).status).toBe(
        400,
      );
    }
    expect((await guest.post('/api/v1/auth/otp/verify', { ...body, code: newer })).status).toBe(
      200,
    );
  });

  it('limits sends to 3 per phone per 15 minutes', async () => {
    const body = { phone: '20123406', purpose: 'guest_checkout' };
    for (let i = 0; i < 3; i++) {
      expect((await new Client(app).post('/api/v1/auth/otp/request', body)).status).toBe(202);
    }
    const res = await new Client(app).post('/api/v1/auth/otp/request', body);
    expect(res.status).toBe(429);
    expect(res.body.code).toBe('OTP_RATE_LIMITED');
    expect(res.body.retryAfterSeconds).toBeGreaterThan(0);
  });

  it('rejects invalid and landline numbers', async () => {
    const res = await new Client(app).post('/api/v1/auth/otp/request', {
      phone: '+1 202 555 0143',
      purpose: 'guest_checkout',
    });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('PHONE_INVALID');
  });
});

describe('admin login with TOTP', () => {
  async function createAdmin() {
    const email = uniqueEmail();
    const secret = generateTotpSecret();
    const [user] = await infra.deps.db
      .insert(users)
      .values({ email, emailVerifiedAt: new Date(), passwordHash: await hash(PASSWORD) })
      .returning();
    await infra.deps.db.insert(adminUsers).values({
      userId: user!.id,
      role: 'super',
      totpSecretEnc: encrypt(TEST_ENCRYPTION_KEY, secret),
    });
    return { email, secret };
  }

  it('requires a TOTP code and accepts each code only once', async () => {
    const { email, secret } = await createAdmin();
    const client = new Client(app);
    const login = await client.post('/api/v1/auth/login', { email, password: PASSWORD });
    expect(login.status).toBe(200);
    expect(login.body.challenge).toBe('totp');
    expect(client.cookies.has('rdk_access')).toBe(false);

    const wrong = await client.post('/api/v1/auth/admin/totp/verify', {
      challengeToken: login.body.challengeToken,
      code: totpCode(secret, timeStep() - 5),
    });
    expect(wrong.status).toBe(401);
    expect(wrong.body.code).toBe('TOTP_INVALID');

    const code = totpCode(secret, timeStep());
    const ok = await client.post('/api/v1/auth/admin/totp/verify', {
      challengeToken: login.body.challengeToken,
      code,
    });
    expect(ok.status).toBe(200);
    expect(ok.body.admin).toEqual({ role: 'super', mfa: true });

    // Replay of the same code (e.g. shoulder-surfed) is refused.
    const replay = await new Client(app).post('/api/v1/auth/admin/totp/verify', {
      challengeToken: login.body.challengeToken,
      code,
    });
    expect(replay.status).toBe(401);
    expect(replay.body.code).toBe('TOTP_INVALID');
  });

  it('ends a challenge after five tries, whatever the IP address', async () => {
    await infra.deps.redis.flushall();
    const { email, secret } = await createAdmin();
    const proxied = infra.makeApp({ trustProxy: 1 });
    const login = await new Client(proxied).post('/api/v1/auth/login', {
      email,
      password: PASSWORD,
    });
    const [header, payload, signature] = String(login.body.challengeToken).split('.');
    const attempt = (code: string, n: number, token = login.body.challengeToken as string) =>
      request(proxied)
        .post('/api/v1/auth/admin/totp/verify')
        .set('X-Forwarded-For', `198.51.100.${n}`)
        .send({ challengeToken: token, code });
    for (let n = 1; n <= 5; n++) {
      expect((await attempt(totpCode(secret, timeStep() - 5), n)).status).toBe(401);
    }
    const right = totpCode(secret, timeStep());
    expect((await attempt(right, 6)).status).toBe(429);
    // A differently written signature is still the same challenge.
    expect((await attempt(right, 7, `${header}.${payload}.${signature}=`)).status).toBe(429);
  });

  it('refuses the access token of an ended admin session at once', async () => {
    await infra.deps.redis.flushall();
    const { email, secret } = await createAdmin();
    const client = new Client(app);
    const login = await client.post('/api/v1/auth/login', { email, password: PASSWORD });
    await client.post('/api/v1/auth/admin/totp/verify', {
      challengeToken: login.body.challengeToken,
      code: totpCode(secret, timeStep()),
    });
    const access = `rdk_access=${client.cookies.get('rdk_access')}`;
    const metrics = () => request(app).get('/api/v1/admin/metrics/live').set('Cookie', access);
    expect((await metrics()).status).toBe(200);
    expect((await client.post('/api/v1/auth/logout-all', {})).status).toBeLessThan(300);
    expect((await metrics()).status).toBe(401);
    // Public pages keep working with the old cookie.
    const status = await request(app).get('/api/v1/status').set('Cookie', access);
    expect(status.status).toBe(200);
  });

  it('DEV_SKIP_ADMIN_TOTP signs admins in without the code (local development only)', async () => {
    const { email } = await createAdmin();
    const base = testConfig();
    const devApp = infra.makeApp({ auth: { ...base.auth, skipAdminTotp: true } });
    const client = new Client(devApp);
    const login = await client.post('/api/v1/auth/login', { email, password: PASSWORD });
    expect(login.status).toBe(200);
    expect(login.body.challenge).toBeUndefined();
    expect(login.body.admin).toEqual({ role: 'super', mfa: true });
    expect(client.cookies.has('rdk_access')).toBe(true);
    // The admin API accepts the session.
    const stats = await client.get('/api/v1/admin/metrics/live');
    expect(stats.status).toBe(200);
  });

  it('keeps admins and everyone else on their own sign-in page (portal)', async () => {
    const { email } = await createAdmin();
    for (const portal of ['customer', 'merchant']) {
      const res = await new Client(app).post('/api/v1/auth/login', {
        email,
        password: PASSWORD,
        portal,
      });
      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({ code: 'WRONG_PORTAL', portal: 'admin' });
    }
    const admin = await new Client(app).post('/api/v1/auth/login', {
      email,
      password: PASSWORD,
      portal: 'admin',
    });
    expect(admin.body.challenge).toBe('totp');

    const customer = { email: await registerVerified(), password: PASSWORD };
    const onAdmin = new Client(app);
    const refused = await onAdmin.post('/api/v1/auth/login', { ...customer, portal: 'admin' });
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({ code: 'WRONG_PORTAL', portal: 'customer' });
    expect(onAdmin.cookies.has('rdk_access')).toBe(false);
    // The same person account works on the customer and the business page.
    for (const portal of ['customer', 'merchant']) {
      const ok = await new Client(app).post('/api/v1/auth/login', { ...customer, portal });
      expect(ok.status).toBe(200);
    }
    // A wrong password is still just wrong credentials.
    const wrong = await new Client(app).post('/api/v1/auth/login', {
      email,
      password: 'not-the-password-123',
      portal: 'customer',
    });
    expect(wrong.body.code).toBe('INVALID_CREDENTIALS');
  });

  it('rejects a forged or expired challenge token', async () => {
    const res = await new Client(app).post('/api/v1/auth/admin/totp/verify', {
      challengeToken: 'not-a-real-challenge-token',
      code: '123456',
    });
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('CHALLENGE_EXPIRED');
  });
});

it('rotates native credentials and revokes only the signed-out phone, including push', async () => {
  const email = await registerVerified();
  const native = (path: string) =>
    request(app)
      .post('/api/v1/mobile/auth/' + path)
      .set('X-RDK-Client', 'native');
  const login = () => native('login').send({ email, password: PASSWORD }).expect(200);
  const first = await login(),
    second = await login();
  expect(first.body.accessToken).toBeTruthy();
  expect(String(first.headers['set-cookie'])).not.toContain('rdk_refresh');
  const res = await native('refresh').send({ refreshToken: first.body.refreshToken }).expect(200);
  expect(res.body.refreshToken).not.toBe(first.body.refreshToken);
  const bearer = 'Bearer ' + res.body.accessToken;
  await request(app)
    .put('/api/v1/me/native-device')
    .set('Authorization', bearer)
    .send({ token: 'ExpoPushToken[test_native]', locale: 'da' })
    .expect(204);
  const db = infra.deps.db;
  const uid = String(first.body.user.id);
  const id = randomUUID();
  const remote = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ data: { status: 'ok', id: 'mock-ticket' } }))
    .mockResolvedValueOnce(
      Response.json({
        data: { 'mock-ticket': { status: 'error', details: { error: 'DeviceNotRegistered' } } },
      }),
    );
  try {
    vi.stubEnv('EXPO_PUSH_ENABLED', 'false');
    try {
      expect(await sendNative(db, uid, id)).toBe(0);
      expect(remote).not.toHaveBeenCalled();
      await request(app)
        .put('/api/v1/me/native-device')
        .set('Authorization', bearer)
        .send({ token: 'ExpoPushToken[disabled]', locale: 'da' })
        .expect(404);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(await sendNative(db, uid, id)).toBe(1);
    expect(await sendNative(db, uid, id)).toBe(1);
    expect(remote).toHaveBeenCalledTimes(1);
    await db
      .update(nativeTickets)
      .set({ createdAt: new Date(Date.now() - 1000000) })
      .where(eq(nativeTickets.notificationId, id));
    await checkReceipts(db);
    expect(await nativeTargets(db, uid)).toHaveLength(0);
  } finally {
    remote.mockRestore();
  }
  await request(app)
    .put('/api/v1/me/native-device')
    .set('Authorization', bearer)
    .send({ token: 'ExpoPushToken[other]', locale: 'en' })
    .expect(204);
  await native('logout').send({ refreshToken: res.body.refreshToken }).expect(204);
  expect(await nativeTargets(db, uid)).toHaveLength(0);
  await request(app).get('/api/v1/me/session').set('Authorization', bearer).expect(401);
  await request(app)
    .get('/api/v1/me/session')
    .set('Authorization', 'Bearer ' + second.body.accessToken)
    .expect(200);
  await native('refresh').send({ refreshToken: res.body.refreshToken }).expect(401);
});

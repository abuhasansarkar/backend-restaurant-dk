import { randomInt } from 'node:crypto';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { hash } from '@node-rs/argon2';
import { and, eq, isNull } from 'drizzle-orm';
import type { Express } from 'express';
import { io as ioClient, type Socket as ClientSocket } from 'socket.io-client';
import request from 'supertest';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MemoryMailer } from '../../src/integrations/email/mailer.js';
import { handleStaffEvent } from '../../src/jobs/handlers/staff-events.handler.js';
import { auditLogs } from '../../src/models/audit.js';
import { refreshTokens } from '../../src/models/auth.js';
import { merchants, restaurants, type StaffRole } from '../../src/models/merchants.js';
import { outbox } from '../../src/models/platform.js';
import { staffDevices, staffInvites } from '../../src/models/staff.js';
import { users } from '../../src/models/users.js';
import { WAIT_FOR_REDIS } from '../../src/config/redis.js';
import { createRealtimeEmitter } from '../../src/realtime/emitter.js';
import { attachRealtime, RT_NAMESPACE, RT_PATH } from '../../src/realtime/socket.js';
import { createAccessService, type AccessService } from '../../src/services/access.service.js';
import {
  createMembershipService,
  type MembershipService,
} from '../../src/services/membership.service.js';
import { STAFF_EVENTS } from '../../src/services/staff.service.js';
import { createTokenService } from '../../src/services/token.service.js';
import { startTestInfra, testConfig, type TestInfra } from '../helpers/test-app.js';

let infra: TestInfra;
let app: Express;
let access: AccessService;
let memberships: MembershipService;
const mailer = new MemoryMailer();
const tokens = createTokenService(testConfig().auth.accessTokenSecret);
const PASSWORD = 'correct horse battery staple';
const M = '/api/v1/merchant';

beforeAll(async () => {
  infra = await startTestInfra();
  app = infra.makeApp();
  access = createAccessService({ db: infra.deps.db, redis: infra.deps.redis });
  memberships = createMembershipService({ db: infra.deps.db, access });
});

afterAll(async () => {
  await infra?.stop();
});

beforeEach(async () => {
  // Same IP for every request: fresh rate-limit counters per test.
  await infra.deps.redis.flushall();
});

// ---------- fixtures ----------

let seq = 0;
const uniq = () => `${Date.now()}-${seq++}`;
const phone = () => `+4542${String(randomInt(100_000, 999_999))}`;

async function person(label: string, opts: { password?: boolean; phone?: string } = {}) {
  const [u] = await infra.deps.db
    .insert(users)
    .values({
      email: `${label}-${uniq()}@example.dk`,
      firstName: label,
      ...(opts.password ? { passwordHash: await hash(PASSWORD) } : {}),
      ...(opts.phone ? { phoneE164: opts.phone, phoneVerifiedAt: new Date() } : {}),
    })
    .returning();
  return u!;
}

const bearerFor = async (userId: string) =>
  `Bearer ${await tokens.signAccess({ userId, sessionId: uuidv7(), mfa: false })}`;

/** A merchant with two restaurants; manager/cashier/kitchen/driver in restaurant 1. */
async function merchant(name = `M${seq++}`) {
  const [m] = await infra.deps.db
    .insert(merchants)
    .values({
      legalName: `${name} ApS`,
      cvr: String(randomInt(10_000_000, 99_999_999)),
      status: 'verified',
    })
    .returning();
  const [r1, r2] = await infra.deps.db
    .insert(restaurants)
    .values([
      { merchantId: m!.id, name: `${name} One`, slug: `${name.toLowerCase()}-one-${uniq()}` },
      { merchantId: m!.id, name: `${name} Two`, slug: `${name.toLowerCase()}-two-${uniq()}` },
    ])
    .returning();
  const owner = await person(`${name}-owner`);
  const ownerMembership = await memberships.addMember({
    merchantId: m!.id,
    userId: owner.id,
    isOwner: true,
  });
  const staff = {} as Record<StaffRole, { id: string; email: string; membershipId: string }>;
  for (const role of ['manager', 'cashier', 'kitchen', 'driver'] as const) {
    const u = await person(`${name}-${role}`, { password: true });
    staff[role] = {
      id: u.id,
      email: u.email!,
      membershipId: await memberships.addMember({
        merchantId: m!.id,
        userId: u.id,
        roles: [{ restaurantId: r1!.id, role }],
      }),
    };
  }
  const as = async (who: 'owner' | StaffRole) =>
    bearerFor(who === 'owner' ? owner.id : staff[who].id);
  return { m: m!, r1: r1!, r2: r2!, owner, ownerMembership, staff, as };
}
type Shop = Awaited<ReturnType<typeof merchant>>;

function api(bearer: string | undefined) {
  return (method: 'get' | 'post' | 'patch' | 'delete', path: string, body?: object) => {
    let r = request(app)[method](path);
    if (bearer) r = r.set('Authorization', bearer);
    return body ? r.send(body) : r;
  };
}

/** Cookie jar that echoes the CSRF cookie (a browser on the Next.js app). */
function browser() {
  const jar = new Map<string, string>();
  const call = async (method: 'get' | 'post', path: string, body?: object) => {
    let r = request(app)[method](path);
    if (jar.size) r = r.set('Cookie', [...jar].map(([k, v]) => `${k}=${v}`).join('; '));
    if (jar.get('rdk_csrf')) r = r.set('x-csrf-token', jar.get('rdk_csrf')!);
    const res = body ? await r.send(body) : await r;
    for (const c of ([] as string[]).concat(res.headers['set-cookie'] ?? [])) {
      const [pair] = c.split(';');
      const [k, v] = pair!.split('=');
      if (!v || /Expires=Thu, 01 Jan 1970/i.test(c)) jar.delete(k!);
      else jar.set(k!, v);
    }
    return res;
  };
  return { jar, call };
}

/** Runs pending staff.invited events through the handler, like the worker. */
async function deliverInvites() {
  const rows = await infra.deps.db
    .select()
    .from(outbox)
    .where(and(isNull(outbox.publishedAt), eq(outbox.eventType, STAFF_EVENTS.invited)));
  for (const row of rows) {
    await handleStaffEvent(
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
        sms: infra.deps.sms,
        appPublicUrl: 'http://localhost:3000',
        realtime: null,
      },
    );
    await infra.deps.db
      .update(outbox)
      .set({ status: 'published', publishedAt: new Date() }) // as the relay marks it (F30)
      .where(eq(outbox.id, row.id));
  }
}

const tokenIn = (text: string | undefined) => text?.match(/token=([^\s&]+)/)?.[1];
const lastSmsTo = (to: string) => [...infra.deps.sms.sent].reverse().find((m) => m.to === to);
const lastMailTo = (to: string) => [...mailer.sent].reverse().find((m) => m.to === to);

async function invite(s: Shop, body: object, who: 'owner' | StaffRole = 'owner') {
  return api(await s.as(who))('post', `${M}/staff/invites`, body);
}

// ---------- tests ----------

describe('staff · invites', () => {
  it('phone invite → SMS link → new account → signed in, sees only the assigned restaurant', async () => {
    const s = await merchant();
    const to = phone();
    const res = await invite(s, {
      phone: to.replace('+45', ''), // Danish numbers without a country code are fine
      firstName: 'Ali',
      roles: [{ restaurantId: s.r1.id, role: 'driver' }],
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ phone: to, lastSentAt: null });

    await deliverInvites();
    const sms = lastSmsTo(to);
    expect(sms?.text).toContain(s.r1.name);
    expect(sms?.text).toContain('72 timer');
    const token = tokenIn(sms?.text)!;
    const stored = await infra.deps.db
      .select()
      .from(staffInvites)
      .where(eq(staffInvites.id, res.body.id as string));
    expect(stored[0]!.tokenHash).not.toContain(token); // only a hash is stored

    const b = browser();
    await b.call('get', '/api/v1/me/session'); // CSRF cookie
    const missing = await b.call('post', '/api/v1/auth/staff/accept-invite', { token });
    expect(missing.status).toBe(400);
    expect(missing.body).toMatchObject({
      code: 'ACCOUNT_DETAILS_REQUIRED',
      missing: ['firstName', 'email', 'password'],
    });

    const email = `ali-${uniq()}@example.dk`;
    const accepted = await b.call('post', '/api/v1/auth/staff/accept-invite', {
      token,
      firstName: 'Ali',
      lastName: 'Driver',
      email,
      password: PASSWORD,
    });
    expect(accepted.status).toBe(200);
    expect(accepted.body.user).toMatchObject({
      email,
      emailVerified: false,
      phone: to,
      phoneVerified: true,
      kind: 'person',
    });
    expect(accepted.body.memberships[0].restaurants).toEqual([
      { id: s.r1.id, name: s.r1.name, status: s.r1.status, roles: ['driver'] },
    ]);

    const me = await b.call('get', `${M}/me`);
    expect(me.status).toBe(200);
    expect(me.body.restaurants.map((r: { id: string }) => r.id)).toEqual([s.r1.id]);

    // The same link does not work twice; the account signs in with its password.
    const again = await b.call('post', '/api/v1/auth/staff/accept-invite', { token });
    expect(again.body.code).toBe('TOKEN_INVALID');
    const login = await request(app).post('/api/v1/auth/login').send({ email, password: PASSWORD });
    expect(login.status).toBe(200);

    // The email they typed gets a verification link.
    const verify = await infra.deps.db
      .select()
      .from(outbox)
      .where(eq(outbox.eventType, 'auth.email_verification_requested'));
    const newUserId = accepted.body.user.id as string;
    expect(verify.some((e) => (e.payload as { userId: string }).userId === newUserId)).toBe(true);
  });

  it('existing account: must sign in first; a different account is refused', async () => {
    const s = await merchant();
    const existing = await person('existing', { password: true });
    const created = await invite(s, {
      email: existing.email,
      locale: 'en',
      roles: [{ restaurantId: s.r2.id, role: 'cashier' }],
    });
    expect(created.status).toBe(201);
    await deliverInvites();
    const mail = lastMailTo(existing.email!);
    expect(mail?.subject).toBe(`Invitation from ${s.r2.name}`);
    const token = tokenIn(mail?.text)!;

    const anon = browser();
    await anon.call('get', '/api/v1/me/session');
    const r1 = await anon.call('post', '/api/v1/auth/staff/accept-invite', { token });
    expect(r1.body.code).toBe('SIGN_IN_REQUIRED');

    const other = await person('other', { password: true });
    const wrong = browser();
    await wrong.call('get', '/api/v1/me/session');
    await wrong.call('post', '/api/v1/auth/login', { email: other.email, password: PASSWORD });
    const r2 = await wrong.call('post', '/api/v1/auth/staff/accept-invite', { token });
    expect(r2.body.code).toBe('WRONG_ACCOUNT');

    const right = browser();
    await right.call('get', '/api/v1/me/session');
    await right.call('post', '/api/v1/auth/login', { email: existing.email, password: PASSWORD });
    const ok = await right.call('post', '/api/v1/auth/staff/accept-invite', { token });
    expect(ok.status).toBe(200);
    expect(ok.body.memberships[0]).toMatchObject({ merchantId: s.m.id, isOwner: false });
    expect((await access.get(existing.id))!.restaurants.map((r) => r.id)).toEqual([s.r2.id]);
  });

  it('resend replaces the link; expired and withdrawn links stop working', async () => {
    const s = await merchant();
    const email = `resend-${uniq()}@example.dk`;
    const created = await invite(s, { email, roles: [{ restaurantId: s.r1.id, role: 'kitchen' }] });
    await deliverInvites();
    const first = tokenIn(lastMailTo(email)?.text)!;

    const resent = await api(await s.as('owner'))(
      'post',
      `${M}/staff/invites/${created.body.id}/resend`,
    );
    expect(resent.status).toBe(200);
    await deliverInvites();
    const second = tokenIn(lastMailTo(email)?.text)!;
    expect(second).not.toBe(first);

    const b = browser();
    await b.call('get', '/api/v1/me/session');
    const body = { firstName: 'K', password: PASSWORD };
    expect(
      (await b.call('post', '/api/v1/auth/staff/accept-invite', { token: first, ...body })).body
        .code,
    ).toBe('TOKEN_INVALID');

    // Expired.
    await infra.deps.db
      .update(staffInvites)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(staffInvites.id, created.body.id as string));
    expect(
      (await b.call('post', '/api/v1/auth/staff/accept-invite', { token: second, ...body })).body
        .code,
    ).toBe('TOKEN_INVALID');

    // Withdrawn (a resend would have revived it; withdrawing ends it for good).
    const owner = api(await s.as('owner'));
    expect((await owner('delete', `${M}/staff/invites/${created.body.id}`)).status).toBe(204);
    expect((await owner('delete', `${M}/staff/invites/${created.body.id}`)).body.code).toBe(
      'INVITE_NOT_PENDING',
    );
    expect((await owner('post', `${M}/staff/invites/${created.body.id}/resend`)).body.code).toBe(
      'INVITE_NOT_PENDING',
    );
  });

  it('who may invite whom', async () => {
    const s = await merchant();
    const other = await merchant();
    const email = () => `x-${uniq()}@example.dk`;
    const r1 = s.r1.id;

    // Managers: their restaurants only, never the manager role.
    expect(
      (
        await invite(
          s,
          { email: email(), roles: [{ restaurantId: r1, role: 'manager' }] },
          'manager',
        )
      ).body.code,
    ).toBe('MANAGER_PROTECTED');
    expect(
      (
        await invite(
          s,
          { email: email(), roles: [{ restaurantId: s.r2.id, role: 'cashier' }] },
          'manager',
        )
      ).body.code,
    ).toBe('FORBIDDEN');
    expect(
      (
        await invite(
          s,
          { email: email(), roles: [{ restaurantId: r1, role: 'cashier' }] },
          'manager',
        )
      ).status,
    ).toBe(201);
    // Cashiers cannot invite at all.
    const cashier = await invite(
      s,
      { email: email(), roles: [{ restaurantId: r1, role: 'kitchen' }] },
      'cashier',
    );
    expect(cashier.body).toMatchObject({ code: 'FORBIDDEN', permission: 'staff.write' });
    // Owners: not into another merchant's restaurant.
    expect(
      (await invite(s, { email: email(), roles: [{ restaurantId: other.r1.id, role: 'cashier' }] }))
        .body.code,
    ).toBe('RESTAURANT_NOT_IN_MERCHANT');
    // Already here / works elsewhere.
    expect(
      (
        await invite(s, {
          email: s.staff.cashier.email,
          roles: [{ restaurantId: r1, role: 'kitchen' }],
        })
      ).body.code,
    ).toBe('ALREADY_STAFF');
    expect(
      (
        await invite(s, {
          email: other.staff.cashier.email,
          roles: [{ restaurantId: r1, role: 'kitchen' }],
        })
      ).body.code,
    ).toBe('MEMBER_OF_OTHER_MERCHANT');
    // Validation: a contact and at least one role.
    expect((await invite(s, { roles: [{ restaurantId: r1, role: 'kitchen' }] })).status).toBe(400);
    expect((await invite(s, { email: email(), roles: [] })).status).toBe(400);
    expect(
      (await invite(s, { phone: '12 34', roles: [{ restaurantId: r1, role: 'kitchen' }] })).status,
    ).toBe(400); // not a phone number

    // A manager cannot touch an owner's manager invite; another merchant gets 404.
    const mgrInvite = await invite(s, {
      email: email(),
      roles: [{ restaurantId: r1, role: 'manager' }],
    });
    expect(
      (await api(await s.as('manager'))('delete', `${M}/staff/invites/${mgrInvite.body.id}`)).body
        .code,
    ).toBe('MANAGER_PROTECTED');
    expect(
      (await api(await other.as('owner'))('delete', `${M}/staff/invites/${mgrInvite.body.id}`))
        .status,
    ).toBe(404);

    const audit = await infra.deps.db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.merchantId, s.m.id), eq(auditLogs.action, 'staff.invited')));
    expect(audit.length).toBe(2);
  });

  it('a second invite to the same person withdraws the first; 20 invites per hour', async () => {
    const s = await merchant();
    const email = `twice-${uniq()}@example.dk`;
    const a = await invite(s, { email, roles: [{ restaurantId: s.r1.id, role: 'kitchen' }] });
    const b = await invite(s, { email, roles: [{ restaurantId: s.r1.id, role: 'cashier' }] });
    const rows = await infra.deps.db
      .select()
      .from(staffInvites)
      .where(eq(staffInvites.merchantId, s.m.id));
    expect(rows.find((r) => r.id === a.body.id)!.revokedAt).not.toBeNull();
    expect(rows.find((r) => r.id === b.body.id)!.revokedAt).toBeNull();

    let last = 0;
    for (let i = 0; i < 19; i++) {
      last = (
        await invite(s, {
          email: `bulk-${i}-${uniq()}@example.dk`,
          roles: [{ restaurantId: s.r1.id, role: 'kitchen' }],
        })
      ).status;
    }
    expect(last).toBe(429);
  });
});

describe('staff · list, roles, deactivation', () => {
  it('list: members incl. owners, pending invites, devices; manageable flags', async () => {
    const s = await merchant();
    await invite(s, {
      email: `p-${uniq()}@example.dk`,
      roles: [{ restaurantId: s.r1.id, role: 'kitchen' }],
    });
    await invite(s, {
      email: `q-${uniq()}@example.dk`,
      roles: [{ restaurantId: s.r2.id, role: 'kitchen' }],
    });
    await api(await s.as('owner'))('post', `${M}/restaurants/${s.r1.id}/devices`, {
      name: 'Køkkenskærm',
    });

    const list = await api(await s.as('manager'))('get', `${M}/restaurants/${s.r1.id}/staff`);
    expect(list.status).toBe(200);
    const byId = (id: string) => list.body.members.find((m: { userId: string }) => m.userId === id);
    expect(list.body.members).toHaveLength(5); // owner + 4 staff; the device is listed apart
    expect(byId(s.owner.id)).toMatchObject({ isOwner: true, manageable: false });
    expect(byId(s.staff.cashier.id)).toMatchObject({
      rolesHere: ['cashier'],
      status: 'active',
      manageable: true,
    });
    expect(byId(s.staff.manager.id).manageable).toBe(false); // themselves
    expect(list.body.invites).toHaveLength(1); // only this restaurant's
    expect(list.body.devices).toEqual([
      expect.objectContaining({ name: 'Køkkenskærm', paired: false, pairingPending: true }),
    ]);

    expect(
      (await api(await s.as('cashier'))('get', `${M}/restaurants/${s.r1.id}/staff`)).status,
    ).toBe(403);
    const stranger = await merchant();
    expect(
      (await api(await stranger.as('owner'))('get', `${M}/restaurants/${s.r1.id}/staff`)).status,
    ).toBe(404);
  });

  it('roles: managers change cashiers within their restaurant, not managers', async () => {
    const s = await merchant();
    const mgr = api(await s.as('manager'));
    const cashierRoles = `${M}/staff/${s.staff.cashier.membershipId}/roles`;
    expect(
      (await mgr('patch', cashierRoles, { roles: [{ restaurantId: s.r1.id, role: 'kitchen' }] }))
        .status,
    ).toBe(204);
    expect((await access.get(s.staff.cashier.id))!.restaurants[0]!.roles).toEqual(['kitchen']);
    expect(
      (await mgr('patch', cashierRoles, { roles: [{ restaurantId: s.r1.id, role: 'manager' }] }))
        .body.code,
    ).toBe('MANAGER_PROTECTED');

    // A second manager is out of reach for the first.
    const second = await person('mgr2');
    const secondId = await memberships.addMember({
      merchantId: s.m.id,
      userId: second.id,
      roles: [{ restaurantId: s.r1.id, role: 'manager' }],
    });
    expect(
      (
        await mgr('patch', `${M}/staff/${secondId}/roles`, {
          roles: [{ restaurantId: s.r1.id, role: 'kitchen' }],
        })
      ).body.code,
    ).toBe('MANAGER_PROTECTED');
    expect((await mgr('post', `${M}/staff/${secondId}/deactivate`)).body.code).toBe(
      'MANAGER_PROTECTED',
    );
    // Owners can.
    expect(
      (await api(await s.as('owner'))('post', `${M}/staff/${secondId}/deactivate`)).status,
    ).toBe(204);
  });

  it('deactivation: access, sessions and refresh stop at once; reactivation restores the roles', async () => {
    const s = await merchant();
    const b = browser();
    await b.call('get', '/api/v1/me/session');
    await b.call('post', '/api/v1/auth/login', {
      email: s.staff.cashier.email,
      password: PASSWORD,
    });
    expect((await b.call('get', `${M}/me`)).status).toBe(200);

    const owner = api(await s.as('owner'));
    expect(
      (await owner('post', `${M}/staff/${s.staff.cashier.membershipId}/deactivate`)).status,
    ).toBe(204);

    // The very next request (same, still unexpired access token) is refused.
    expect((await b.call('get', `${M}/me`)).status).toBe(403);
    expect((await b.call('get', `${M}/restaurants/${s.r1.id}/orders`)).status).toBe(404);
    expect((await b.call('post', '/api/v1/auth/refresh')).status).toBe(401);
    const live = await infra.deps.db
      .select()
      .from(refreshTokens)
      .where(and(eq(refreshTokens.userId, s.staff.cashier.id), isNull(refreshTokens.revokedAt)));
    expect(live).toHaveLength(0);

    // Shown as deactivated in the list; cannot be deactivated twice.
    const list = await owner('get', `${M}/restaurants/${s.r1.id}/staff`);
    expect(
      list.body.members.find((m: { userId: string }) => m.userId === s.staff.cashier.id),
    ).toMatchObject({ status: 'deactivated', rolesHere: ['cashier'] });
    expect(
      (await owner('post', `${M}/staff/${s.staff.cashier.membershipId}/deactivate`)).status,
    ).toBe(404);

    expect(
      (await owner('post', `${M}/staff/${s.staff.cashier.membershipId}/reactivate`)).status,
    ).toBe(204);
    expect((await access.get(s.staff.cashier.id))!.restaurants[0]!.roles).toEqual(['cashier']);

    // Nobody deactivates themselves; the audit trail has both changes.
    expect((await owner('post', `${M}/staff/${s.ownerMembership}/deactivate`)).body.code).toBe(
      'CANNOT_CHANGE_SELF',
    );
    const audit = await infra.deps.db
      .select({ action: auditLogs.action })
      .from(auditLogs)
      .where(eq(auditLogs.entityId, s.staff.cashier.membershipId));
    expect(audit.map((a) => a.action)).toEqual(
      expect.arrayContaining(['staff.deactivated', 'staff.reactivated']),
    );
  });

  it('reactivation is refused once the person works for another merchant', async () => {
    const s = await merchant();
    const other = await merchant();
    await memberships.deactivate((await access.get(s.owner.id))!, s.staff.driver.membershipId);
    await memberships.addMember({
      merchantId: other.m.id,
      userId: s.staff.driver.id,
      roles: [{ restaurantId: other.r1.id, role: 'driver' }],
    });
    expect(
      (
        await api(await s.as('owner'))(
          'post',
          `${M}/staff/${s.staff.driver.membershipId}/reactivate`,
        )
      ).body.code,
    ).toBe('MEMBER_OF_OTHER_MERCHANT');
  });
});

describe('staff · kitchen devices', () => {
  it('create → pair → kitchen session for 90 days → re-pair signs the old one out → remove', async () => {
    const s = await merchant();
    const mgr = api(await s.as('manager'));
    const created = await mgr('post', `${M}/restaurants/${s.r1.id}/devices`, {
      name: 'Køkken 1',
    });
    expect(created.status).toBe(201);
    const code = created.body.pairingCode as string;
    expect(code).toMatch(/^[2-9A-HJKMNP-Z]{8}$/);

    const tablet = browser();
    await tablet.call('get', '/api/v1/me/session');
    const typed = `${code.slice(0, 4).toLowerCase()}-${code.slice(4)}`;
    const paired = await tablet.call('post', '/api/v1/auth/device/pair', { code: typed });
    expect(paired.status).toBe(200);
    expect(paired.body.user).toMatchObject({ kind: 'device', firstName: 'Køkken 1', email: null });
    expect(paired.body.memberships[0].restaurants).toEqual([
      { id: s.r1.id, name: s.r1.name, status: s.r1.status, roles: ['kitchen'] },
    ]);
    const deviceUserId = paired.body.user.id as string;
    const [session] = await infra.deps.db
      .select()
      .from(refreshTokens)
      .where(and(eq(refreshTokens.userId, deviceUserId), isNull(refreshTokens.revokedAt)));
    const days = (session!.expiresAt.getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(89);

    // The kitchen display only (F19): no order details with customer data, no staff list.
    expect((await tablet.call('get', `${M}/restaurants/${s.r1.id}/kitchen/queue`)).status).toBe(
      200,
    );
    const orders = await tablet.call('get', `${M}/restaurants/${s.r1.id}/orders`);
    expect(orders.status).toBe(403);
    expect(orders.body.code).toBe('DEVICE_NOT_ALLOWED');
    expect((await tablet.call('get', `${M}/restaurants/${s.r1.id}/staff`)).status).toBe(403);
    expect((await tablet.call('get', `${M}/restaurants/${s.r2.id}/kitchen/queue`)).status).toBe(
      404,
    );

    // A code works once.
    const reuse = await browser().call('post', '/api/v1/auth/device/pair', { code });
    expect(reuse.body.code).toBe('PAIRING_CODE_INVALID');

    // Its role is fixed.
    const [membership] = await infra.deps.db
      .select()
      .from(staffDevices)
      .where(eq(staffDevices.userId, deviceUserId));
    const deviceAccess = (await access.get(deviceUserId))!;
    expect(
      (
        await api(await s.as('owner'))('patch', `${M}/staff/${deviceAccess.membershipId}/roles`, {
          roles: [{ restaurantId: s.r1.id, role: 'cashier' }],
        })
      ).body.code,
    ).toBe('DEVICE_ROLES_FIXED');

    // New code (replaced tablet): the old session cannot refresh.
    const fresh = await mgr(
      'post',
      `${M}/restaurants/${s.r1.id}/devices/${membership!.id}/pairing-code`,
    );
    expect(fresh.status).toBe(200);
    expect((await tablet.call('post', '/api/v1/auth/refresh')).status).toBe(401);
    const tablet2 = browser();
    await tablet2.call('get', '/api/v1/me/session');
    expect(
      (await tablet2.call('post', '/api/v1/auth/device/pair', { code: fresh.body.pairingCode }))
        .status,
    ).toBe(200);

    // Removed: access stops at once.
    expect(
      (await mgr('delete', `${M}/restaurants/${s.r1.id}/devices/${membership!.id}`)).status,
    ).toBe(204);
    expect((await tablet2.call('get', `${M}/restaurants/${s.r1.id}/kitchen/queue`)).status).toBe(
      404,
    );
    expect((await tablet2.call('post', '/api/v1/auth/refresh')).status).toBe(401);
    const list = await mgr('get', `${M}/restaurants/${s.r1.id}/staff`);
    expect(list.body.devices).toEqual([]);

    // Another merchant cannot touch it; cashiers cannot create devices.
    const other = await merchant();
    expect(
      (
        await api(await other.as('owner'))(
          'delete',
          `${M}/restaurants/${s.r1.id}/devices/${membership!.id}`,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await api(await s.as('cashier'))('post', `${M}/restaurants/${s.r1.id}/devices`, {
          name: 'x',
        })
      ).status,
    ).toBe(403);
  });

  it('pairing codes expire after 10 minutes', async () => {
    const s = await merchant();
    const created = await api(await s.as('owner'))('post', `${M}/restaurants/${s.r1.id}/devices`, {
      name: 'Bar',
    });
    await infra.deps.db
      .update(staffDevices)
      .set({ pairingExpiresAt: new Date(Date.now() - 1000) })
      .where(eq(staffDevices.id, created.body.device.id as string));
    const res = await browser().call('post', '/api/v1/auth/device/pair', {
      code: created.body.pairingCode,
    });
    expect(res.body.code).toBe('PAIRING_CODE_INVALID');
  });
});

describe('staff · sockets', () => {
  let server: HttpServer;
  let url: string;
  beforeAll(async () => {
    server = createServer(app);
    attachRealtime(server, {
      db: infra.deps.db,
      redis: infra.deps.redis,
      tokens,
      access,
      origins: testConfig().corsOrigins,
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}${RT_NAMESPACE}`;
  });
  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('a deactivated member’s sockets are closed by the worker (via Redis)', async () => {
    const s = await merchant();
    const bearer = await s.as('kitchen');
    const socket: ClientSocket = await new Promise((resolve, reject) => {
      const c = ioClient(url, {
        path: RT_PATH,
        transports: ['websocket'],
        reconnection: false,
        auth: { token: bearer.slice('Bearer '.length) },
      });
      c.on('connect', () => resolve(c));
      c.on('connect_error', reject);
    });
    // The personal room cannot be left on request.
    await socket.emitWithAck('leave', { room: `user:${s.staff.kitchen.id}` });
    const closed = new Promise<string>((resolve) => socket.on('disconnect', resolve));

    await api(await s.as('owner'))('post', `${M}/staff/${s.staff.kitchen.membershipId}/deactivate`);
    const changed = (
      await infra.deps.db
        .select()
        .from(outbox)
        .where(and(eq(outbox.eventType, 'membership.changed'), eq(outbox.aggregateId, s.m.id)))
    ).find((e) => (e.payload as { change: string }).change === 'deactivated')!;
    await handleStaffEvent(
      {
        outboxId: Number(changed.id),
        aggregate: changed.aggregate,
        aggregateId: changed.aggregateId,
        eventType: changed.eventType,
        payload: changed.payload as Record<string, unknown>,
        occurredAt: changed.createdAt.toISOString(),
      },
      {
        db: infra.deps.db,
        mailer,
        sms: infra.deps.sms,
        appPublicUrl: 'http://localhost:3000',
        realtime: createRealtimeEmitter(infra.deps.redis.duplicate(WAIT_FOR_REDIS)),
      },
    );
    expect(await closed).toBe('io server disconnect');
    socket.close();
  });
});

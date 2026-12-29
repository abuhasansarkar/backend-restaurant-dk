import { and, eq } from 'drizzle-orm';
import type { Express } from 'express';
import request from 'supertest';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN_INVITE_EVENTS } from '../../src/config/admin.js';
import { MAINTENANCE_SETTING } from '../../src/config/settings.js';
import { adminInvites, complaints } from '../../src/models/admin.js';
import { auditLogs } from '../../src/models/audit.js';
import { restaurantOrders } from '../../src/models/orders.js';
import { outbox } from '../../src/models/platform.js';
import { reviews } from '../../src/models/reviews.js';
import { adminUsers, users, type AdminRole } from '../../src/models/users.js';
import { createAccessService } from '../../src/services/access.service.js';
import { issueAdminInviteToken } from '../../src/services/admin-users.service.js';
import {
  createMembershipService,
  type MembershipService,
} from '../../src/services/membership.service.js';
import { clearSettingsCache } from '../../src/services/settings.service.js';
import { createTokenService } from '../../src/services/token.service.js';
import { timeStep, totpCode } from '../../src/utils/totp.js';
import { createOrderFixtures, type Shop } from '../helpers/order-fixtures.js';
import { startTestInfra, testConfig, type TestInfra } from '../helpers/test-app.js';

/*
 * Production gaps: customer problem reports (C11), order search and filters (P03), terminal
 * date filter (P06), refund method (P07), device rename (M14), review filters (M15), activity
 * actor filter (M19), alert switches (M20), admin invites (SA02), maintenance mode (SA03), and
 * the platform-wide admin lists (AD12, SA08, SA09).
 */

let infra: TestInfra;
let app: Express;
let memberships: MembershipService;
const tokens = createTokenService(testConfig().auth.accessTokenSecret);

beforeAll(async () => {
  infra = await startTestInfra();
  app = infra.makeApp();
  const access = createAccessService({ db: infra.deps.db, redis: infra.deps.redis });
  memberships = createMembershipService({ db: infra.deps.db, access });
});

afterAll(async () => {
  await infra?.stop();
});

const fx = createOrderFixtures(() => ({ infra, app, memberships }), tokens);
const { shop, customer, placeOrder, user, client } = fx;
const reason = 'Requested by the platform team';

async function admin(role: AdminRole) {
  const u = await user(`gap-admin-${role}`);
  await infra.deps.db.insert(adminUsers).values({ userId: u.id, role, totpSecretEnc: 'test' });
  const bearer = `Bearer ${await tokens.signAccess({
    userId: u.id,
    sessionId: uuidv7(),
    mfa: true,
    adminRole: role,
  })}`;
  const call = (method: 'get' | 'post' | 'put', path: string, body?: object) => {
    const r = request(app)[method](`/api/v1/admin${path}`).set('Authorization', bearer);
    return body ? r.send(body) : r;
  };
  return { ...u, bearer, call };
}

const merchantCall = (
  s: Shop,
  method: 'get' | 'post' | 'patch',
  path: string,
  role: keyof Shop['staff'] = 'manager',
  body?: object,
) => {
  const agent = request(app);
  const r = agent[method](`/api/v1/merchant/restaurants/${s.id}${path}`).set(
    'Authorization',
    s.staff[role].bearer,
  );
  return body ? r.send(body) : r;
};

describe('C11 · customer problem reports', () => {
  it('the order’s customer reports once; others get 404; support sees it as source customer', async () => {
    const s = await shop();
    const c = await customer();
    const o = await placeOrder(s, c, 'pickup');

    const tooShort = await c.call('post', `/orders/${o.id}/complaints`, {
      category: 'missing_item',
      message: 'kort',
    });
    expect(tooShort.status).toBe(400);

    const res = await c.call('post', `/orders/${o.id}/complaints`, {
      category: 'missing_item',
      message: 'Der manglede en cola i posen.',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({ orderId: o.id, category: 'missing_item', status: 'open' });
    expect(res.body).not.toHaveProperty('messages');

    const again = await c.call('post', `/orders/${o.id}/complaints`, {
      category: 'quality',
      message: 'Maden var også kold.',
    });
    expect(again.body.code).toBe('COMPLAINT_ALREADY_OPEN');

    const list = await c.call('get', `/orders/${o.id}/complaints`);
    expect(list.body.items).toHaveLength(1);

    const stranger = await customer();
    expect((await stranger.call('get', `/orders/${o.id}/complaints`)).status).toBe(404);
    expect((await request(app).get(`/api/v1/orders/${o.id}/complaints`)).status).toBe(401);

    const [row] = await infra.deps.db
      .select()
      .from(complaints)
      .where(eq(complaints.id, res.body.id as string));
    expect(row).toMatchObject({
      source: 'customer',
      restaurantOrderId: o.id,
      checkoutId: o.checkoutId,
      customerUserId: c.user.id,
      restaurantId: s.id,
    });
    expect(row!.messages[0]).toMatchObject({ kind: 'customer', authorUserId: c.user.id });

    const support = await admin('support');
    const queue = await support.call('get', `/complaints?source=customer&restaurantId=${s.id}`);
    expect(queue.status).toBe(200);
    expect(queue.body.items.map((i: { id: string }) => i.id)).toContain(res.body.id);
  });

  it('guests report through their checkout cookie; the 14-day window is enforced', async () => {
    const s = await shop();
    const phone = `+4552${String(Date.now()).slice(-6)}`;
    const guest = client({ guestPhone: phone });
    const o = await placeOrder(s, guest, 'pickup');
    const ok = await guest.call('post', `/orders/${o.id}/complaints`, {
      category: 'late',
      message: 'Ordren var en time forsinket.',
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);

    const c = await customer();
    const old = await placeOrder(s, c, 'pickup');
    await infra.deps.db
      .update(restaurantOrders)
      .set({ createdAt: new Date(Date.now() - 15 * 86_400_000) })
      .where(eq(restaurantOrders.id, old.id));
    const late = await c.call('post', `/orders/${old.id}/complaints`, {
      category: 'quality',
      message: 'Det her er for sent at klage.',
    });
    expect(late.body.code).toBe('COMPLAINT_WINDOW_CLOSED');
  });
});

describe('P03 · order search and filters', () => {
  it('filters the active list by number, customer name, fulfilment and payment method', async () => {
    const s = await shop();
    const c = await customer();
    const pickup = await placeOrder(s, c, 'pickup');
    const delivery = await placeOrder(s, await customer(), 'delivery');
    const [row] = await infra.deps.db
      .select({ number: restaurantOrders.orderNumber })
      .from(restaurantOrders)
      .where(eq(restaurantOrders.id, pickup.id));
    const ids = (res: request.Response) => res.body.items.map((i: { id: string }) => i.id);

    const byNumber = await s.api('get', `?q=${encodeURIComponent(row!.number)}`);
    expect(byNumber.status, JSON.stringify(byNumber.body)).toBe(200);
    expect(ids(byNumber)).toEqual([pickup.id]);

    expect(ids(await s.api('get', '?fulfilment=delivery'))).toEqual([delivery.id]);
    expect(ids(await s.api('get', '?payment=pay_at_pickup'))).toEqual([pickup.id]);
    expect(ids(await s.api('get', '?payment=pay_on_delivery,pay_at_pickup')).sort()).toEqual(
      [pickup.id, delivery.id].sort(),
    );
    expect((await s.api('get', '?payment=bitcoin')).status).toBe(400);
    expect(ids(await s.api('get', '?q=nobody-has-this-name'))).toEqual([]);
  });
});

describe('P06 · terminal transactions date filter', () => {
  it('accepts from/to and refuses an inverted range', async () => {
    const s = await shop();
    const ok = await merchantCall(
      s,
      'get',
      '/terminal-transactions?from=2026-01-01T00:00:00Z&to=2026-02-01T00:00:00Z',
    );
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.items).toEqual([]);
    const bad = await merchantCall(
      s,
      'get',
      '/terminal-transactions?from=2026-03-01T00:00:00Z&to=2026-02-01T00:00:00Z',
    );
    expect(bad.status).toBe(400);
  });
});

describe('P07 · refund method', () => {
  it('stores how an offline refund was paid back', async () => {
    const s = await shop();
    const o = await placeOrder(s, await customer(), 'pickup');
    await s.api('post', `/${o.id}/accept`, 'kitchen', { prepMinutes: 10, version: 1 });
    await merchantCall(s, 'post', `/orders/${o.id}/mark-paid`, 'cashier', {
      method: 'cash',
      amountOre: 10000,
    });
    const res = await merchantCall(s, 'post', `/orders/${o.id}/refunds`, 'manager', {
      amountOre: 2000,
      reason: 'Manglende drikkevare',
      method: 'mobilepay',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.refund).toMatchObject({ method: 'mobilepay', handled: 'offline' });
    const detail = await s.api('get', `/${o.id}`);
    expect(detail.body.refunds[0]).toMatchObject({ method: 'mobilepay' });

    const bad = await merchantCall(s, 'post', `/orders/${o.id}/refunds`, 'manager', {
      amountOre: 100,
      reason: 'Forkert metode',
      method: 'crypto',
    });
    expect(bad.status).toBe(400);
  });
});

describe('M14 · rename a kitchen screen', () => {
  it('renames without unpairing; audited; other restaurants get 404', async () => {
    const s = await shop();
    const created = await merchantCall(s, 'post', '/devices', 'manager', { name: 'Køkken 1' });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const id = created.body.device.id as string;

    const renamed = await merchantCall(s, 'patch', `/devices/${id}`, 'manager', {
      name: 'Grill',
    });
    expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
    expect(renamed.body).toEqual({ id, name: 'Grill' });
    expect(
      (await merchantCall(s, 'patch', `/devices/${id}`, 'kitchen', { name: 'X' })).status,
    ).toBe(403);

    const other = await shop();
    expect(
      (await merchantCall(other, 'patch', `/devices/${id}`, 'manager', { name: 'Y' })).status,
    ).toBe(404);

    const [audit] = await infra.deps.db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.entityId, id), eq(auditLogs.action, 'staff.device_renamed')));
    expect(audit?.after).toEqual({ name: 'Grill' });
  });
});

describe('M15 · review filters', () => {
  it('filters by stars and by unanswered', async () => {
    const s = await shop();
    const made: { id: string; rating: number; reply: string | null }[] = [];
    for (const [rating, reply] of [
      [1, null],
      [2, 'Undskyld!'],
      [5, null],
    ] as const) {
      const c = await customer();
      const o = await placeOrder(s, c, 'pickup');
      const [r] = await infra.deps.db
        .insert(reviews)
        .values({
          restaurantOrderId: o.id,
          restaurantId: s.id,
          customerUserId: c.user.id,
          rating,
          status: 'published',
          reply,
        })
        .returning();
      made.push({ id: r!.id, rating, reply });
    }
    const ids = (res: request.Response) => res.body.items.map((i: { id: string }) => i.id).sort();
    const low = made
      .filter((m) => m.rating <= 2)
      .map((m) => m.id)
      .sort();
    const open = made
      .filter((m) => !m.reply)
      .map((m) => m.id)
      .sort();

    const byStars = await merchantCall(s, 'get', '/reviews?rating=1,2');
    expect(byStars.status, JSON.stringify(byStars.body)).toBe(200);
    expect(ids(byStars)).toEqual(low);
    expect(ids(await merchantCall(s, 'get', '/reviews?unanswered=true'))).toEqual(open);
    expect(byStars.body.stats.count).toBeGreaterThanOrEqual(0);
    expect((await merchantCall(s, 'get', '/reviews?rating=6')).status).toBe(400);
  });
});

describe('M19 · activity actor filter', () => {
  it('shows one staff member’s changes; platform staff can never be filtered for', async () => {
    const s = await shop();
    await merchantCall(s, 'post', '/devices', 'manager', { name: 'Køkken A' });
    const mine = await merchantCall(s, 'get', `/activity?actor=${s.staff.manager.id}`, 'owner');
    expect(mine.status, JSON.stringify(mine.body)).toBe(200);
    expect(mine.body.items.length).toBeGreaterThan(0);
    for (const item of mine.body.items as { actor: { userId: string } }[]) {
      expect(item.actor.userId).toBe(s.staff.manager.id);
    }
    const nobody = await merchantCall(s, 'get', `/activity?actor=${s.staff.cashier.id}`, 'owner');
    expect(nobody.body.items).toEqual([]);
    expect((await merchantCall(s, 'get', '/activity?actor=nope', 'owner')).status).toBe(400);
  });
});

describe('M20 · my alert switches', () => {
  it('defaults on, changes only what is sent', async () => {
    const c = await customer();
    expect((await c.call('get', '/me/notification-preferences')).body).toEqual({
      escalationSms: true,
      newOrderPush: true,
    });
    const put = await c.call('put', '/me/notification-preferences', { escalationSms: false });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(put.body).toEqual({ escalationSms: false, newOrderPush: true });
    expect((await c.call('put', '/me/notification-preferences', {})).status).toBe(400);
    expect((await request(app).get('/api/v1/me/notification-preferences')).status).toBe(401);
    const [u] = await infra.deps.db.select().from(users).where(eq(users.id, c.user.id));
    expect(u!.notificationPrefs).toEqual({ escalationSms: false });
  });
});

describe('SA03 · maintenance mode', () => {
  it('pauses new checkouts with 503 and shows in /status', async () => {
    const superA = await admin('super');
    const s = await shop();
    const c = await customer();
    expect((await request(app).get('/api/v1/status')).body).toMatchObject({ maintenance: false });

    const on = await superA.call('put', `/settings/${MAINTENANCE_SETTING}`, {
      value: 1,
      version: 0,
      reason,
    });
    expect(on.status, JSON.stringify(on.body)).toBe(200);
    clearSettingsCache();
    try {
      expect((await request(app).get('/api/v1/status')).body).toMatchObject({ maintenance: true });
      await c.call('get', '/cart');
      expect((await c.call('post', '/cart/items', { itemId: s.dish.id })).status).toBe(201);
      const placed = await c.call(
        'post',
        '/checkouts',
        { groups: [{ restaurantId: s.id, fulfilment: 'pickup', paymentMethod: 'pay_at_pickup' }] },
        { 'Idempotency-Key': `gaps-${uuidv7()}` },
      );
      expect(placed.status).toBe(503);
      expect(placed.body.code).toBe('MAINTENANCE');
      expect(placed.headers['retry-after']).toBe('300');
    } finally {
      await superA.call('put', `/settings/${MAINTENANCE_SETTING}`, {
        value: null,
        version: 1,
        reason,
      });
      clearSettingsCache();
    }
    expect((await request(app).get('/api/v1/status')).body).toMatchObject({ maintenance: false });
  });
});

describe('SA02 · admin invitations', () => {
  it('invite → enrol TOTP → accept; the secret never reaches the inviter', async () => {
    const superA = await admin('super');
    const email = `new-admin-${Date.now()}@example.dk`;
    const invited = await superA.call('post', '/admin-invites', {
      email,
      role: 'support',
      firstName: 'Nora',
      reason,
    });
    expect(invited.status, JSON.stringify(invited.body)).toBe(201);
    expect(JSON.stringify(invited.body)).not.toMatch(/secret|token/i);
    expect(
      (await superA.call('post', '/admin-invites', { email, role: 'sales', reason })).body.code,
    ).toBe('INVITE_PENDING');
    const [event] = await infra.deps.db
      .select()
      .from(outbox)
      .where(
        and(
          eq(outbox.eventType, ADMIN_INVITE_EVENTS.invited),
          eq(outbox.aggregateId, invited.body.id as string),
        ),
      );
    expect(event).toBeTruthy();
    expect((await superA.call('get', '/admin-invites')).body.items[0]).toMatchObject({ email });

    // The worker's step: a link token (only its hash is stored).
    const issued = await issueAdminInviteToken(infra.deps.db, invited.body.id as string);
    const token = issued!.token;

    const badToken = await request(app)
      .post('/api/v1/auth/admin-invite/enrol')
      .send({ token: 'x'.repeat(40) });
    expect(badToken.body.code).toBe('TOKEN_INVALID');
    const notEnrolled = await request(app).post('/api/v1/auth/admin-invite/accept').send({
      token,
      code: '123456',
      password: 'Long-enough-password-2026',
    });
    expect(notEnrolled.body.code).toBe('TOTP_NOT_ENROLLED');

    const enrol = await request(app).post('/api/v1/auth/admin-invite/enrol').send({ token });
    expect(enrol.status, JSON.stringify(enrol.body)).toBe(200);
    expect(enrol.body).toMatchObject({ email, role: 'support', existingAccount: false });
    expect(enrol.body.otpauthUrl).toMatch(/^otpauth:\/\/totp\//);

    const wrong = await request(app).post('/api/v1/auth/admin-invite/accept').send({
      token,
      code: '000000',
      password: 'Long-enough-password-2026',
    });
    expect(wrong.body.code).toBe('TOTP_INVALID');

    const accepted = await request(app)
      .post('/api/v1/auth/admin-invite/accept')
      .send({
        token,
        code: totpCode(enrol.body.secret as string, timeStep()),
        password: 'Long-enough-password-2026',
      });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(201);
    expect(accepted.body).toEqual({ email, role: 'support' });

    const [u] = await infra.deps.db.select().from(users).where(eq(users.email, email));
    const [a] = await infra.deps.db.select().from(adminUsers).where(eq(adminUsers.userId, u!.id));
    expect(a).toMatchObject({ role: 'support' });
    expect(u!.firstName).toBe('Nora');
    const [inv] = await infra.deps.db
      .select()
      .from(adminInvites)
      .where(eq(adminInvites.id, invited.body.id as string));
    expect(inv).toMatchObject({ acceptedUserId: u!.id, tokenHash: null });

    // The link is used up; inviting an admin again is refused.
    expect(
      (await request(app).post('/api/v1/auth/admin-invite/enrol').send({ token })).body.code,
    ).toBe('TOKEN_INVALID');
    expect(
      (await superA.call('post', '/admin-invites', { email, role: 'sales', reason })).body.code,
    ).toBe('ALREADY_ADMIN');
  });

  it('support cannot invite; a withdrawn invite stops working', async () => {
    const superA = await admin('super');
    const support = await admin('support');
    const email = `withdrawn-${Date.now()}@example.dk`;
    expect(
      (await support.call('post', '/admin-invites', { email, role: 'sales', reason })).status,
    ).toBe(403);
    const invited = await superA.call('post', '/admin-invites', { email, role: 'sales', reason });
    const issued = await issueAdminInviteToken(infra.deps.db, invited.body.id as string);
    const revoked = await superA.call('post', `/admin-invites/${invited.body.id}/revoke`, {
      reason,
    });
    expect(revoked.status).toBe(204);
    expect(
      (await request(app).post('/api/v1/auth/admin-invite/enrol').send({ token: issued!.token }))
        .body.code,
    ).toBe('TOKEN_INVALID');
  });
});

describe('AD12 · SA08 · SA09 · platform-wide lists', () => {
  it('answer with pages; each list needs its permission', async () => {
    const superA = await admin('super');
    const support = await admin('support');
    const sales = await admin('sales');

    const terminals = await sales.call('get', '/pos-devices?q=serial');
    expect(terminals.status, JSON.stringify(terminals.body)).toBe(200);
    expect(terminals.body).toMatchObject({ total: expect.any(Number), pageSize: 50 });

    const sessions = await support.call('get', '/payments/sessions?status=open');
    expect(sessions.status, JSON.stringify(sessions.body)).toBe(200);
    expect(sessions.body).toHaveProperty('last24h');
    expect((await support.call('get', '/payments/accounts')).status).toBe(200);
    expect((await sales.call('get', '/payments/sessions')).status).toBe(403);

    const statements = await superA.call('get', '/statements?period=2026-11');
    expect(statements.status, JSON.stringify(statements.body)).toBe(200);
    expect(statements.body.totals).toMatchObject({ commissionOre: 0 });
    expect((await support.call('get', '/statements')).status).toBe(403);
    expect((await superA.call('get', '/statements?period=2026-13')).status).toBe(400);
  });
});

import { and, eq } from 'drizzle-orm';
import type { Express } from 'express';
import request from 'supertest';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SUPPORT_SESSION_STARTED } from '../../src/config/admin.js';
import { planNotifications } from '../../src/jobs/handlers/notification-events.handler.js';
import { supportSessions } from '../../src/models/admin.js';
import { auditLogs } from '../../src/models/audit.js';
import { cuisines, restaurantCuisines } from '../../src/models/hours.js';
import { outbox } from '../../src/models/platform.js';
import { adminUsers, users, type AdminRole } from '../../src/models/users.js';
import { createAccessService } from '../../src/services/access.service.js';
import {
  createMembershipService,
  type MembershipService,
} from '../../src/services/membership.service.js';
import { clearSettingsCache } from '../../src/services/settings.service.js';
import { createTokenService } from '../../src/services/token.service.js';
import { createOrderFixtures } from '../helpers/order-fixtures.js';
import { startTestInfra, testConfig, type TestInfra } from '../helpers/test-app.js';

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
const { shop, customer, placeOrder, user, HOME } = fx;
const reason = 'Customer called the hotline';

/** An admin account (admin_users row) and a signed-in bearer with MFA. */
async function admin(role: AdminRole) {
  const u = await user(`admin-${role}`);
  await infra.deps.db.insert(adminUsers).values({ userId: u.id, role, totpSecretEnc: 'test' });
  const bearer = `Bearer ${await tokens.signAccess({
    userId: u.id,
    sessionId: uuidv7(),
    mfa: true,
    adminRole: role,
  })}`;
  const call = (
    method: 'get' | 'post' | 'put' | 'patch' | 'delete',
    path: string,
    body?: object,
  ) => {
    const r = request(app)[method](`/api/v1/admin${path}`).set('Authorization', bearer);
    return body ? r.send(body) : r;
  };
  return { ...u, bearer, call };
}
type Admin = Awaited<ReturnType<typeof admin>>;

let superA: Admin;
let support: Admin;
let sales: Admin;
beforeAll(async () => {
  superA = await admin('super');
  support = await admin('support');
  sales = await admin('sales');
});

describe('admin · access', () => {
  it('needs an admin with MFA; each role sees its own areas', async () => {
    const plain = await customer();
    expect((await request(app).get('/api/v1/admin/metrics/live')).status).toBe(401);
    expect(
      (await request(app).get('/api/v1/admin/metrics/live').set('Authorization', plain.user.id))
        .status,
    ).toBe(401);
    const noMfa = `Bearer ${await tokens.signAccess({
      userId: superA.id,
      sessionId: uuidv7(),
      mfa: false,
      adminRole: 'super',
    })}`;
    expect(
      (await request(app).get('/api/v1/admin/metrics/live').set('Authorization', noMfa)).status,
    ).toBe(403);

    const matrix: [Admin, string, number][] = [
      [sales, '/metrics/live', 200],
      [sales, '/merchants', 200],
      [sales, '/checkouts', 403],
      [sales, '/customers', 403],
      [sales, '/complaints', 403],
      [sales, '/settings', 403],
      [sales, '/support-sessions', 403],
      [support, '/checkouts', 200],
      [support, '/customers', 200],
      [support, '/complaints', 200],
      [support, '/support-sessions', 200],
      [support, '/settings', 403],
      [support, '/admin-users', 403],
      [superA, '/settings', 200],
      [superA, '/admin-users', 200],
      [superA, '/cuisines', 200],
    ];
    for (const [who, path, status] of matrix) {
      const res = await who.call('get', path);
      expect(res.status, `${who.firstName} ${path}`).toBe(status);
      if (status === 200) expect(res.headers['cache-control']).toBe('private, no-store');
    }
  });

  it('the IP allow-list refuses other networks', async () => {
    const closed = infra.makeApp({ adminIpAllowlist: ['10.0.0.0/8'] });
    const res = await request(closed)
      .get('/api/v1/admin/metrics/live')
      .set('Authorization', superA.bearer);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('ADMIN_IP_NOT_ALLOWED');
    const open = infra.makeApp({ adminIpAllowlist: ['127.0.0.1'] });
    expect(
      (await request(open).get('/api/v1/admin/metrics/live').set('Authorization', superA.bearer))
        .status,
    ).toBe(200);
  });
});

describe('admin · dashboard, search, checkouts', () => {
  it('counts today, finds an order three ways and shows its timeline', async () => {
    const s = await shop('Admin Pizza');
    const c = await customer();
    const o = await placeOrder(s, c, 'pickup');
    const acc = await s.api('post', `/${o.id}/accept`, 'manager', { prepMinutes: 10, version: 1 });
    expect(acc.status).toBe(200);

    expect((await request(app).get('/api/v1/admin/metrics/push')).status).toBe(401);
    const stats = await support.call('get', '/metrics/push');
    expect(stats.status).toBe(200);
    expect(stats.body).toMatchObject({
      registered: expect.any(Number),
      used: expect.any(Number),
      failed: expect.any(Number),
    });
    const m = await support.call('get', '/metrics/live');
    expect(m.status).toBe(200);
    expect(m.body.ordersToday).toBeGreaterThanOrEqual(1);
    expect(m.body.liveRestaurants).toBeGreaterThanOrEqual(1);
    expect(m.body.businessDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    const number = (await fx.orderRow(o.id)).orderNumber;
    const local = c.user.phoneE164!.slice(3).replace(/(\d{2})(?=\d)/g, '$1 ');
    for (const q of [number, local, c.user.email!]) {
      const res = await support.call('get', `/search?q=${encodeURIComponent(q)}`);
      expect(res.status, q).toBe(200);
      expect(
        (res.body.orders as { orderId: string }[]).map((x) => x.orderId),
        q,
      ).toContain(o.id);
    }
    const byName = await support.call('get', '/search?q=Admin%20Pizza');
    expect(byName.body.restaurants.map((r: { id: string }) => r.id)).toContain(s.id);
    expect(byName.body.customers).toEqual([]);

    // Sales: restaurants only.
    const salesSearch = await sales.call('get', `/search?q=${encodeURIComponent(number)}`);
    expect(salesSearch.body).toMatchObject({ orders: null, customers: null });
    expect(Array.isArray(salesSearch.body.restaurants)).toBe(true);

    const detail = await support.call('get', `/checkouts/${o.checkoutId}`);
    expect(detail.status).toBe(200);
    expect(detail.body.orders).toHaveLength(1);
    expect(detail.body.orders[0]).toMatchObject({ id: o.id, restaurantId: s.id });
    const kinds = new Set((detail.body.timeline as { kind: string }[]).map((t) => t.kind));
    expect(kinds).toContain('order_status');
    const times = (detail.body.timeline as { at: string }[]).map((t) => t.at);
    expect([...times].sort()).toEqual(times);

    expect((await support.call('get', `/checkouts/${uuidv7()}`)).status).toBe(404);
    const list = await support.call('get', `/checkouts?q=${encodeURIComponent(number)}`);
    expect(list.body.items.map((x: { id: string }) => x.id)).toContain(o.checkoutId);

    // AD06 filters: state and Copenhagen date range.
    const ids = async (qs: string) => {
      const res = await support.call('get', `/checkouts?q=${encodeURIComponent(number)}&${qs}`);
      expect(res.status, qs).toBe(200);
      return (res.body.items as { id: string }[]).map((x) => x.id);
    };
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Copenhagen' }).format(
      new Date(),
    );
    expect(await ids('state=open')).toContain(o.checkoutId);
    expect(await ids('state=done')).not.toContain(o.checkoutId);
    expect(await ids('state=cancelled')).not.toContain(o.checkoutId);
    expect(await ids(`from=${today}&to=${today}`)).toContain(o.checkoutId);
    expect(await ids('to=2020-01-01')).not.toContain(o.checkoutId);
    expect((await support.call('get', '/checkouts?state=nope')).status).toBe(400);
    expect((await support.call('get', '/checkouts?from=01-01-2026')).status).toBe(400);
  });

  it('merchant and restaurant detail', async () => {
    const s = await shop('Admin Detail');
    const r = await sales.call('get', `/restaurants/${s.id}`);
    expect(r.status).toBe(200);
    expect(r.body.restaurant).toMatchObject({ id: s.id, status: 'live' });
    const m = await sales.call('get', `/merchants/${s.merchantId}`);
    expect(m.status).toBe(200);
    expect(m.body.restaurants.map((x: { id: string }) => x.id)).toEqual([s.id]);
    expect(m.body.members.length).toBe(5);
    expect((await sales.call('get', `/restaurants?q=Admin%20Detail`)).body.items).toHaveLength(1);
  });
});

describe('admin · customers', () => {
  it('blocks login, refresh and ordering; the phone too; unblocks', async () => {
    const s = await shop();
    const c = await customer();
    await placeOrder(s, c, 'pickup'); // creates the customer row

    expect(
      (await support.call('post', `/customers/${c.user.id}/block`, { reason: 'x' })).status,
    ).toBe(400);
    const blocked = await support.call('post', `/customers/${c.user.id}/block`, {
      reason,
      blockPhone: true,
    });
    expect(blocked.status, JSON.stringify(blocked.body)).toBe(200);
    expect(blocked.body.status).toBe('blocked');
    expect(
      (await support.call('post', `/customers/${c.user.id}/block`, { reason })).body.code,
    ).toBe('ALREADY_BLOCKED');

    // Ordering is refused, also as a guest with the same phone.
    await c.call('post', '/cart/items', { itemId: s.dish.id });
    const again = await c.call(
      'post',
      '/checkouts',
      { groups: [{ restaurantId: s.id, fulfilment: 'pickup', paymentMethod: 'pay_at_pickup' }] },
      { 'Idempotency-Key': uuidv7() },
    );
    expect(again.status).toBe(403);
    expect(again.body.code).toBe('CUSTOMER_BLOCKED');
    const guest = fx.client({ guestPhone: c.user.phoneE164! });
    await guest.call('get', '/cart');
    await guest.call('post', '/cart/items', { itemId: s.dish.id });
    const g = await guest.call(
      'post',
      '/checkouts',
      {
        contact: { name: 'Gæst' },
        groups: [{ restaurantId: s.id, fulfilment: 'pickup', paymentMethod: 'pay_at_pickup' }],
      },
      { 'Idempotency-Key': uuidv7() },
    );
    expect(g.body.code).toBe('CUSTOMER_BLOCKED');

    const audit = await infra.deps.db
      .select()
      .from(auditLogs)
      .where(
        and(eq(auditLogs.entityId, c.user.id), eq(auditLogs.action, 'admin.customer_blocked')),
      );
    expect(audit).toHaveLength(1);
    expect(audit[0]!.reason).toBe(reason);

    const unblocked = await support.call('post', `/customers/${c.user.id}/unblock`, { reason });
    expect(unblocked.status).toBe(200);
    expect(unblocked.body.status).toBe('active');
    const g2 = await guest.call(
      'post',
      '/checkouts',
      {
        contact: { name: 'Gæst' },
        groups: [{ restaurantId: s.id, fulfilment: 'pickup', paymentMethod: 'pay_at_pickup' }],
      },
      { 'Idempotency-Key': uuidv7() },
    );
    expect(g2.body.code).not.toBe('CUSTOMER_BLOCKED');

    // Sales may not block; admins cannot be blocked here.
    expect((await sales.call('post', `/customers/${c.user.id}/block`, { reason })).status).toBe(
      403,
    );
    expect((await support.call('post', `/customers/${superA.id}/block`, { reason })).status).toBe(
      404,
    );
  });
});

describe('admin · complaints', () => {
  it('opens from an order, assigns, notes, resolves with a version', async () => {
    const s = await shop();
    const c = await customer();
    const o = await placeOrder(s, c, 'pickup');

    expect(
      (await support.call('post', '/complaints', { category: 'late', subject: 'No link here' }))
        .body.code,
    ).toBe('COMPLAINT_LINK_REQUIRED');
    expect(
      (
        await support.call('post', '/complaints', {
          category: 'late',
          subject: 'Late',
          restaurantOrderId: o.id,
          assignedTo: sales.id,
        })
      ).body.code,
    ).toBe('ASSIGNEE_NOT_SUPPORT');

    const created = await support.call('post', '/complaints', {
      category: 'late',
      subject: 'Food came an hour late',
      message: 'Customer says 60 minutes late',
      restaurantOrderId: o.id,
      assignedTo: support.id,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body).toMatchObject({
      status: 'in_progress',
      checkoutId: o.checkoutId,
      customerUserId: c.user.id,
      restaurantId: s.id,
      version: 1,
    });
    expect(created.body.messages).toHaveLength(1);
    const id = created.body.id as string;

    const noted = await support.call('post', `/complaints/${id}/messages`, { text: 'Called shop' });
    expect(noted.status).toBe(201);
    expect(noted.body.messages[1]).toMatchObject({ kind: 'support', authorUserId: support.id });

    expect(
      (await support.call('patch', `/complaints/${id}`, { version: 1, status: 'resolved' })).body
        .code,
    ).toBe('COMPLAINT_VERSION_CONFLICT');
    expect(
      (await support.call('patch', `/complaints/${id}`, { version: 2, status: 'resolved' })).body
        .code,
    ).toBe('RESOLUTION_REQUIRED');
    const resolved = await support.call('patch', `/complaints/${id}`, {
      version: 2,
      status: 'resolved',
      resolution: 'Voucher offered by the restaurant',
    });
    expect(resolved.status).toBe(200);
    expect(resolved.body.resolvedAt).not.toBeNull();

    const mine = await support.call('get', '/complaints?assignedTo=me');
    expect(mine.body.items.map((x: { id: string }) => x.id)).toContain(id);
    const timeline = await support.call('get', `/checkouts/${o.checkoutId}`);
    expect(timeline.body.timeline.some((t: { kind: string }) => t.kind === 'complaint')).toBe(true);
  });
});

describe('admin · settings', () => {
  it('saves with a version, checks bounds and rules, and applies at once', async () => {
    const list = await superA.call('get', '/settings');
    const max = list.body.items.find((s: { key: string }) => s.key === 'checkout.max_restaurants');
    expect(max).toMatchObject({ overridden: false, version: 0 });

    expect(
      (
        await superA.call('put', '/settings/checkout.max_restaurants', {
          value: 99,
          version: 0,
          reason,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await superA.call('put', '/settings/orders.ack_escalation_minutes', {
          value: 30,
          version: 0,
          reason,
        })
      ).status,
    ).toBe(400); // longer than the 8 min expiry

    const saved = await superA.call('put', '/settings/checkout.max_restaurants', {
      value: 1,
      version: 0,
      reason,
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body).toMatchObject({ value: 1, overridden: true, version: 1 });
    expect(
      (
        await superA.call('put', '/settings/checkout.max_restaurants', {
          value: 2,
          version: 0,
          reason,
        })
      ).body.code,
    ).toBe('SETTINGS_VERSION_CONFLICT');

    // One restaurant per checkout now.
    const [a, b] = [await shop(), await shop()];
    const c = await customer();
    await c.call('get', '/cart');
    expect((await c.call('post', '/cart/items', { itemId: a.dish.id })).status).toBe(201);
    const second = await c.call('post', '/cart/items', { itemId: b.dish.id });
    expect(second.status).toBe(409);
    expect(second.body.code).toBe('CART_RESTAURANT_LIMIT');

    const reset = await superA.call('put', '/settings/checkout.max_restaurants', {
      value: null,
      version: 1,
      reason,
    });
    expect(reset.body).toMatchObject({ overridden: false, version: 0 });
    expect((await c.call('post', '/cart/items', { itemId: b.dish.id })).status).toBe(201);
    clearSettingsCache();
  });
});

describe('admin · catalog', () => {
  it('cuisines: add, rename, refuse deleting one in use', async () => {
    const add = await superA.call('post', '/cuisines', {
      code: 'nordic-test',
      nameDa: 'Nordisk',
      nameEn: 'Nordic',
    });
    expect(add.status, JSON.stringify(add.body)).toBe(201);
    expect(
      (await superA.call('post', '/cuisines', { code: 'nordic-test', nameDa: 'N', nameEn: 'N' }))
        .body.code,
    ).toBe('CUISINE_EXISTS');
    expect(
      (await superA.call('patch', '/cuisines/nordic-test', { nameEn: 'New Nordic' })).body.nameEn,
    ).toBe('New Nordic');
    const s = await shop();
    await infra.deps.db
      .insert(restaurantCuisines)
      .values({ restaurantId: s.id, cuisineCode: 'nordic-test' });
    const inUse = await superA.call('delete', '/cuisines/nordic-test');
    expect(inUse.body).toMatchObject({ code: 'CUISINE_IN_USE', restaurants: 1 });
    await infra.deps.db.delete(restaurantCuisines).where(eq(restaurantCuisines.restaurantId, s.id));
    expect((await superA.call('delete', '/cuisines/nordic-test')).status).toBe(204);
    expect(
      await infra.deps.db.select().from(cuisines).where(eq(cuisines.code, 'nordic-test')),
    ).toEqual([]);
    expect((await superA.call('delete', '/cuisines/nordic-test')).status).toBe(404);
  });

  it('banners show only while running, per city', async () => {
    const now = Date.now();
    const iso = (d: number) => new Date(now + d * 3600_000).toISOString();
    const running = await superA.call('post', '/banners', {
      titleDa: 'Gratis levering',
      imageUrl: 'https://cdn.example.dk/a.jpg',
      linkUrl: '/restauranter',
      startsAt: iso(-1),
      endsAt: iso(24),
    });
    expect(running.status, JSON.stringify(running.body)).toBe(201);
    await superA.call('post', '/banners', {
      titleDa: 'Senere',
      imageUrl: 'https://cdn.example.dk/b.jpg',
      startsAt: iso(48),
    });
    await superA.call('post', '/banners', {
      titleDa: 'Kun Aarhus',
      imageUrl: 'https://cdn.example.dk/c.jpg',
      startsAt: iso(-1),
      cities: ['Aarhus'],
    });
    const titles = async (city?: string) =>
      (
        await request(app)
          .get('/api/v1/banners')
          .query(city ? { city } : {})
      ).body.items.map((b: { title: string }) => b.title);
    expect(await titles()).toEqual(['Gratis levering']);
    expect((await titles('Aarhus')).sort()).toEqual(['Gratis levering', 'Kun Aarhus']);

    expect(
      (await superA.call('patch', `/banners/${running.body.id}`, { active: false })).body.active,
    ).toBe(false);
    expect(await titles()).toEqual([]);
    expect(
      (await superA.call('patch', `/banners/${running.body.id}`, { endsAt: iso(-5) })).status,
    ).toBe(400);
  });

  it('service areas close discovery outside them', async () => {
    const s = await shop('Area Shop');
    const discover = (postcode?: string) =>
      request(app)
        .get('/api/v1/restaurants')
        .query({
          lat: HOME.location.lat,
          lng: HOME.location.lng,
          ...(postcode ? { postcode } : {}),
        });

    const before = await request(app).get('/api/v1/service-areas/check?postcode=8000');
    expect(before.body).toMatchObject({ available: true, configured: false });

    const area = await superA.call('post', '/service-areas', {
      name: 'Odense',
      postcodes: ['5000', '5000', '5200'],
    });
    expect(area.status, JSON.stringify(area.body)).toBe(201);
    expect(area.body.postcodes).toEqual(['5000', '5200']);
    expect(
      (await superA.call('post', '/service-areas', { name: 'Fyn', postcodes: ['5200'] })).body.code,
    ).toBe('POSTCODE_IN_OTHER_AREA');
    expect(
      (await superA.call('post', '/service-areas', { name: 'odense', postcodes: ['5300'] })).body
        .code,
    ).toBe('SERVICE_AREA_EXISTS');

    const inside = await discover('5000');
    expect(inside.body.serviceArea).toEqual({ available: true, area: 'Odense' });
    expect(inside.body.items.map((r: { id: string }) => r.id)).toContain(s.id);
    const outside = await discover('8000');
    expect(outside.body.serviceArea).toEqual({ available: false, area: null });
    expect(outside.body.items).toEqual([]);
    expect((await discover()).body.serviceArea).toBeNull();
    expect(
      (await request(app).get('/api/v1/service-areas/check?postcode=8000')).body,
    ).toMatchObject({ available: false, configured: true });

    expect((await superA.call('delete', `/service-areas/${area.body.id}`)).status).toBe(204);
    expect((await discover('8000')).body.serviceArea).toEqual({ available: true, area: null });
  });
});

describe('admin · support sessions', () => {
  it('lets support edit the menu for 30 minutes, audited and told to the owners', async () => {
    const s = await shop('Support Shop');
    const other = await shop('Other Shop');
    const started = await support.call('post', '/support-sessions', {
      restaurantId: s.id,
      reason: 'Owner asked for help with the menu',
    });
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    expect(started.body).toMatchObject({
      restaurantId: s.id,
      merchantId: s.merchantId,
      active: true,
    });
    const id = started.body.id as string;
    expect(started.body.header).toEqual({ name: 'X-Support-Session', value: id });

    const merchant = (
      who: Admin,
      method: 'get' | 'post',
      path: string,
      restaurantId = s.id,
      body?: object,
    ) => {
      const agent = request(app);
      const r = agent[method](`/api/v1/merchant/restaurants/${restaurantId}${path}`)
        .set('Authorization', who.bearer)
        .set('X-Support-Session', id);
      return body ? r.send(body) : r;
    };

    const cat = await merchant(support, 'post', '/menu/categories', s.id, { nameDa: 'Supportret' });
    expect(cat.status, JSON.stringify(cat.body)).toBe(201);
    expect((await merchant(support, 'get', '/menu')).status).toBe(200);
    expect((await merchant(support, 'get', '/staff')).status).toBe(403);
    expect((await merchant(support, 'post', `/orders/${uuidv7()}/accept`)).status).toBe(403);
    expect((await merchant(support, 'get', '/menu', other.id)).status).toBe(404);
    expect((await merchant(sales, 'get', '/menu')).status).toBe(403);

    const tagged = (
      await infra.deps.db.select().from(auditLogs).where(eq(auditLogs.restaurantId, s.id))
    ).filter((a) => (a.metadata as Record<string, unknown> | null)?.supportSessionId === id);
    expect(tagged.length).toBeGreaterThanOrEqual(1);
    expect(tagged[0]!.actorUserId).toBe(support.id);

    await infra.deps.db
      .update(users)
      .set({ emailVerifiedAt: new Date() })
      .where(eq(users.id, s.staff.owner.id));
    const [event] = await infra.deps.db
      .select()
      .from(outbox)
      .where(and(eq(outbox.eventType, SUPPORT_SESSION_STARTED), eq(outbox.aggregateId, id)));
    expect(event).toBeDefined();
    const planned = await planNotifications(
      infra.deps.db,
      {
        outboxId: event!.id,
        aggregate: event!.aggregate,
        aggregateId: event!.aggregateId,
        eventType: event!.eventType,
        payload: event!.payload,
        occurredAt: event!.createdAt.toISOString(),
      },
      'https://app.example.dk',
    );
    const [owner] = await infra.deps.db.select().from(users).where(eq(users.id, s.staff.owner.id));
    expect(planned.map((p) => `${p.channel}:${p.userId}`).sort()).toEqual([
      `email:${owner!.id}`,
      `in_app:${owner!.id}`,
    ]);
    expect(planned.find((p) => p.channel === 'email')!.recipient).toBe(owner!.email);
    // The message opens this restaurant's activity log in the web app.
    expect(planned.map((p) => p.payload.url)).toEqual([
      `/merchant/${s.id}/activity`,
      `/merchant/${s.id}/activity`,
    ]);
    const review = await planNotifications(
      infra.deps.db,
      {
        outboxId: event!.id,
        aggregate: 'review',
        aggregateId: s.id,
        eventType: 'review.published',
        payload: { restaurantId: s.id, rating: 5 },
        occurredAt: event!.createdAt.toISOString(),
      },
      'https://app.example.dk',
    );
    expect(review.length).toBeGreaterThan(0);
    for (const p of review) expect(p.payload.url).toBe(`/merchant/${s.id}/reviews`);

    const listed = await support.call('get', '/support-sessions');
    expect(listed.body.items.map((x: { id: string }) => x.id)).toContain(id);
    const otherSupport = await admin('support');
    expect((await otherSupport.call('delete', `/support-sessions/${id}`)).status).toBe(404);

    const ended = await support.call('delete', `/support-sessions/${id}`);
    expect(ended.status).toBe(200);
    expect(ended.body.active).toBe(false);
    expect((await support.call('delete', `/support-sessions/${id}`)).status).toBe(200);
    const after = await merchant(support, 'get', '/menu');
    expect(after.status).toBe(403);
    expect(after.body.code).toBe('SUPPORT_SESSION_EXPIRED');

    // Expired by time.
    const again = await support.call('post', '/support-sessions', {
      restaurantId: s.id,
      reason: 'Second look at the menu',
    });
    await infra.deps.db
      .update(supportSessions)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(supportSessions.id, again.body.id));
    const late = await request(app)
      .get(`/api/v1/merchant/restaurants/${s.id}/menu`)
      .set('Authorization', support.bearer)
      .set('X-Support-Session', again.body.id);
    expect(late.body.code).toBe('SUPPORT_SESSION_EXPIRED');
  });
});

describe('admin · admin users', () => {
  it('changes roles and revokes, never yourself or the last super admin', async () => {
    const other = await admin('support');
    expect(
      (await superA.call('patch', `/admin-users/${superA.id}`, { role: 'sales', reason })).body
        .code,
    ).toBe('CANNOT_CHANGE_SELF');
    expect(
      (await superA.call('patch', `/admin-users/${other.id}`, { role: 'support', reason })).body
        .code,
    ).toBe('ROLE_UNCHANGED');
    const changed = await superA.call('patch', `/admin-users/${other.id}`, {
      role: 'sales',
      reason,
    });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    expect(changed.body.items.find((a: { userId: string }) => a.userId === other.id).role).toBe(
      'sales',
    );
    expect((await superA.call('post', `/admin-users/${other.id}/revoke`, { reason })).status).toBe(
      204,
    );
    expect(
      await infra.deps.db.select().from(adminUsers).where(eq(adminUsers.userId, other.id)),
    ).toEqual([]);
    expect(
      (await infra.deps.db.select().from(users).where(eq(users.id, other.id)))[0],
    ).toBeDefined();

    // Demoting the only remaining super admin is refused (superA's token still says super).
    const second = await admin('super');
    expect(
      (await second.call('patch', `/admin-users/${superA.id}`, { role: 'support', reason })).status,
    ).toBe(200);
    expect(
      (await superA.call('patch', `/admin-users/${second.id}`, { role: 'support', reason })).body
        .code,
    ).toBe('LAST_SUPER_ADMIN');
    expect(
      (await superA.call('post', `/admin-users/${second.id}/revoke`, { reason })).body.code,
    ).toBe('LAST_SUPER_ADMIN');
    expect(
      (await second.call('patch', `/admin-users/${superA.id}`, { role: 'super', reason })).status,
    ).toBe(200);
  });
});

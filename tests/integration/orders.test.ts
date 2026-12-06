import { randomInt } from 'node:crypto';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { and, eq, inArray } from 'drizzle-orm';
import type { Express } from 'express';
import { io as ioClient, type Socket as ClientSocket } from 'socket.io-client';
import request from 'supertest';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FAKE_ADDRESSES } from '../../src/integrations/address/fake-address-provider.js';
import { handleOrderEvent } from '../../src/jobs/handlers/order-events.handler.js';
import { auditLogs } from '../../src/models/audit.js';
import type { GeoPoint } from '../../src/models/columns.js';
import { openingHours } from '../../src/models/hours.js';
import { menuCategories, menuItems } from '../../src/models/menu.js';
import { merchants, restaurants } from '../../src/models/merchants.js';
import { orderStatusHistory, payments, restaurantOrders } from '../../src/models/orders.js';
import { outbox } from '../../src/models/platform.js';
import { users } from '../../src/models/users.js';
import { createRealtimeEmitter, type RealtimeEmitter } from '../../src/realtime/emitter.js';
import { attachRealtime, ROOMS, RT_NAMESPACE, RT_PATH } from '../../src/realtime/socket.js';
import { createAccessService } from '../../src/services/access.service.js';
import { SYSTEM_ACTOR } from '../../src/services/audit.service.js';
import {
  createMembershipService,
  type MembershipService,
} from '../../src/services/membership.service.js';
import { runOrderLifecycle } from '../../src/services/order.service.js';
import { createTokenService } from '../../src/services/token.service.js';
import { createZoneService } from '../../src/services/zone.service.js';
import { startTestInfra, testConfig, type TestInfra } from '../helpers/test-app.js';

let infra: TestInfra;
let app: Express;
let memberships: MembershipService;
const tokens = createTokenService(testConfig().auth.accessTokenSecret);

beforeAll(async () => {
  infra = await startTestInfra();
  app = infra.makeApp();
  memberships = createMembershipService({
    db: infra.deps.db,
    access: createAccessService({ db: infra.deps.db, redis: infra.deps.redis }),
  });
});

afterAll(async () => {
  await infra?.stop();
});

// ---------- fixtures ----------

const HOME = FAKE_ADDRESSES.find((a) => a.street === 'Vestergade' && a.postcode === '5000')!;
const near = (p: GeoPoint, north: number): GeoPoint => ({
  lat: p.lat + north / 111_320,
  lng: p.lng,
});
let seq = 0;
const phone = () => `+4561${String(randomInt(100_000, 999_999))}`;

async function user(label: string, verifiedPhone = false) {
  const [u] = await infra.deps.db
    .insert(users)
    .values({
      email: `orders-${label}-${Date.now()}-${seq++}@example.dk`,
      firstName: label,
      phoneE164: phone(),
      phoneVerifiedAt: verifiedPhone ? new Date() : null,
    })
    .returning();
  return u!;
}

const bearerFor = async (userId: string, admin?: 'super' | 'support') =>
  `Bearer ${await tokens.signAccess({
    userId,
    sessionId: uuidv7(),
    mfa: !!admin,
    ...(admin ? { adminRole: admin } : {}),
  })}`;

type Role = 'owner' | 'manager' | 'cashier' | 'kitchen' | 'driver';

/** A live restaurant 1 km from HOME (zone 3 km, 29 kr) with a 100 kr dish, open all day, and staff. */
async function shop(name = `Shop ${seq++}`) {
  const db = infra.deps.db;
  const [merchant] = await db
    .insert(merchants)
    .values({
      legalName: `${name} ApS`,
      cvr: String(randomInt(10_000_000, 99_999_999)),
      status: 'verified',
    })
    .returning();
  const [r] = await db
    .insert(restaurants)
    .values({
      merchantId: merchant!.id,
      name,
      slug: `orders-${seq++}-${Date.now()}`,
      location: near(HOME.location, 1000),
      addressStreet: 'Testvej 1',
      addressPostcode: '5000',
      addressCity: 'Odense C',
    })
    .returning();
  await createZoneService({ db }).create(
    { restaurantId: r!.id, merchantId: merchant!.id },
    {
      kind: 'radius',
      name: 'Zone',
      radiusM: 3000,
      deliveryFeeOre: 2900,
      minOrderOre: 5000,
      extraMinutes: 0,
      priority: 0,
      active: true,
    },
    SYSTEM_ACTOR,
  );
  await db.insert(openingHours).values(
    [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({
      restaurantId: r!.id,
      weekday,
      opensAt: '00:00',
      closesAt: '24:00',
    })),
  );
  const [cat] = await db
    .insert(menuCategories)
    .values({ restaurantId: r!.id, nameDa: 'Menu' })
    .returning();
  const [dish] = await db
    .insert(menuItems)
    .values({
      restaurantId: r!.id,
      categoryId: cat!.id,
      nameDa: 'Ret',
      basePriceOre: 10000,
      allergensDeclaredAt: new Date(),
    })
    .returning();
  await db.update(restaurants).set({ status: 'live' }).where(eq(restaurants.id, r!.id));

  const staff = {} as Record<Role, { id: string; bearer: string; phone: string }>;
  for (const role of ['owner', 'manager', 'cashier', 'kitchen', 'driver'] as const) {
    const u = await user(`${name}-${role}`, true);
    await memberships.addMember({
      merchantId: merchant!.id,
      userId: u.id,
      ...(role === 'owner' ? { isOwner: true } : { roles: [{ restaurantId: r!.id, role }] }),
    });
    staff[role] = { id: u.id, bearer: await bearerFor(u.id), phone: u.phoneE164! };
  }
  const base = `/api/v1/merchant/restaurants/${r!.id}/orders`;
  const api = (method: 'get' | 'post', path: string, role: Role = 'manager', body?: object) => {
    const req = request(app)[method](`${base}${path}`).set('Authorization', staff[role].bearer);
    return body ? req.send(body) : req;
  };
  return { ...r!, dish: dish!, staff, api };
}
type Shop = Awaited<ReturnType<typeof shop>>;

/** A customer (Bearer) or a guest (cookies + CSRF) client. */
function client(opts: { bearer?: string; guestPhone?: string } = {}) {
  const jar = new Map<string, string>();
  const call = async (
    method: 'get' | 'post' | 'put',
    path: string,
    body?: object,
    headers: Record<string, string> = {},
  ) => {
    if (opts.guestPhone && !jar.has('rdk_guest'))
      jar.set('rdk_guest', await tokens.signGuest({ phone: opts.guestPhone }));
    let r = request(app)[method](`/api/v1${path}`);
    if (jar.size) r = r.set('Cookie', [...jar].map(([k, v]) => `${k}=${v}`).join('; '));
    if (jar.get('rdk_csrf')) r = r.set('x-csrf-token', jar.get('rdk_csrf')!);
    if (opts.bearer) r = r.set('Authorization', opts.bearer);
    for (const [k, v] of Object.entries(headers)) r = r.set(k, v);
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
type Client = ReturnType<typeof client>;

async function customer() {
  const u = await user('customer', true);
  return { user: u, ...client({ bearer: await bearerFor(u.id) }) };
}

/** Places one order at the shop (1 dish; delivery to HOME or pickup). */
async function placeOrder(
  s: Shop,
  c: Client,
  fulfilment: 'delivery' | 'pickup' = 'pickup',
  extra: Record<string, unknown> = {},
) {
  await c.call('get', '/cart');
  expect((await c.call('post', '/cart/items', { itemId: s.dish.id })).status).toBe(201);
  if (fulfilment === 'delivery') await c.call('put', '/cart/address', { providerId: HOME.id });
  const res = await c.call(
    'post',
    '/checkouts',
    {
      ...(c.jar.has('rdk_guest') ? { contact: { name: 'Gæst' } } : {}),
      groups: [
        {
          restaurantId: s.id,
          fulfilment,
          paymentMethod: fulfilment === 'delivery' ? 'pay_on_delivery' : 'pay_at_pickup',
          ...extra,
        },
      ],
    },
    { 'Idempotency-Key': `orders-${uuidv7()}` },
  );
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const o = res.body.orders[0] as { id: string; version: number; status: string };
  return { ...o, checkoutId: res.body.id as string };
}

const orderRow = async (id: string) =>
  (await infra.deps.db.select().from(restaurantOrders).where(eq(restaurantOrders.id, id)))[0]!;
const paymentOf = async (id: string) =>
  (await infra.deps.db.select().from(payments).where(eq(payments.restaurantOrderId, id)))[0]!;

// ---------- tests ----------

describe('orders · the happy paths', () => {
  it('pickup: placed → accepted → preparing → ready → picked up → completed, with history and events', async () => {
    const s = await shop();
    const c = await customer();
    const o = await placeOrder(s, c);
    expect(o).toMatchObject({ status: 'placed', version: 1 });

    const active = await s.api('get', '');
    expect(active.status, JSON.stringify(active.body)).toBe(200);
    expect(active.body.items.map((x: { id: string }) => x.id)).toEqual([o.id]);
    expect(active.body.items[0]).toMatchObject({ scheduled: false, contact: { name: 'customer' } });
    expect(active.body.items[0].releasedAt).not.toBeNull();

    const before = Date.now();
    let res = await s.api('post', `/${o.id}/accept`, 'kitchen', { prepMinutes: 15, version: 1 });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'accepted', version: 2, prepMinutes: 15 });
    const ready = Date.parse(res.body.estimatedReadyAt);
    expect(ready - before).toBeGreaterThanOrEqual(15 * 60_000 - 1000);
    expect(ready - before).toBeLessThan(15 * 60_000 + 5000);
    expect(res.body.estimatedDeliveryAt).toBeNull();

    res = await s.api('post', `/${o.id}/status`, 'kitchen', { to: 'preparing', version: 2 });
    expect(res.body).toMatchObject({ status: 'preparing', version: 3 });
    res = await s.api('post', `/${o.id}/status`, 'kitchen', { to: 'ready', version: 3 });
    expect(res.body).toMatchObject({ status: 'ready', version: 4 });
    expect(res.body.readyAt).not.toBeNull();
    res = await s.api('post', `/${o.id}/status`, 'cashier', { to: 'picked_up', version: 4 });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'completed', version: 5 });
    expect(res.body.completedAt).not.toBeNull();
    expect(res.body.closedAt).not.toBeNull();
    expect(res.body.history.map((h: { to: string }) => h.to)).toEqual([
      'placed',
      'accepted',
      'preparing',
      'ready',
      'picked_up',
      'completed',
    ]);

    const events = await infra.deps.db
      .select()
      .from(outbox)
      .where(and(eq(outbox.aggregateId, o.id), eq(outbox.eventType, 'order.updated')));
    expect(events.map((e) => [e.payload.status, e.payload.version])).toEqual([
      ['accepted', 2],
      ['preparing', 3],
      ['ready', 4],
      ['completed', 5],
    ]);

    // The customer sees it, with the version for socket events.
    const mine = await c.call('get', `/checkouts/${o.checkoutId}`);
    expect(mine.body.orders[0]).toMatchObject({ status: 'completed', version: 5 });
    // Finished orders move to "completed"; detail endpoint works.
    expect((await s.api('get', '')).body.items).toEqual([]);
    const done = await s.api('get', '?status=completed');
    expect(done.body.items.map((x: { id: string }) => x.id)).toEqual([o.id]);
    expect((await s.api('get', `/${o.id}`)).body.history).toHaveLength(6);
  });

  it('delivery: accepting sets the delivery estimate; delivery orders are not "picked up"', async () => {
    const s = await shop();
    const o = await placeOrder(s, await customer(), 'delivery');
    const res = await s.api('post', `/${o.id}/accept`, 'manager', { prepMinutes: 20, version: 1 });
    const ready = Date.parse(res.body.estimatedReadyAt);
    const delivery = Date.parse(res.body.estimatedDeliveryAt);
    // 1 km at 15 km/h = 4 minutes.
    expect(delivery - ready).toBe(4 * 60_000);
    await s.api('post', `/${o.id}/status`, 'manager', { to: 'ready', version: 2 });
    const handover = await s.api('post', `/${o.id}/status`, 'manager', {
      to: 'picked_up',
      version: 3,
    });
    expect(handover.status).toBe(409);
    expect(handover.body.code).toBe('ORDER_TRANSITION_NOT_ALLOWED');
  });

  it('reject: reason for the customer, the note stays internal, payment cancelled', async () => {
    const s = await shop();
    const c = await customer();
    const o = await placeOrder(s, c);
    const res = await s.api('post', `/${o.id}/reject`, 'cashier', {
      reason: 'too_busy',
      note: 'Ovnen er i stykker',
      version: 1,
    });
    expect(res.body).toMatchObject({
      status: 'rejected',
      cancelReason: 'too_busy',
      cancelNote: 'Ovnen er i stykker',
    });
    expect((await paymentOf(o.id)).status).toBe('cancelled');
    const mine = await c.call('get', `/checkouts/${o.checkoutId}`);
    expect(mine.body.orders[0]).toMatchObject({ status: 'rejected', cancelReason: 'too_busy' });
    expect(JSON.stringify(mine.body)).not.toContain('Ovnen');
  });
});

describe('orders · rules and permissions', () => {
  it('the role decides: kitchen cannot reject, hand over or cancel; drivers see nothing; other merchants 404', async () => {
    const s = await shop();
    const o = await placeOrder(s, await customer());
    expect(
      (await s.api('post', `/${o.id}/reject`, 'kitchen', { reason: 'too_busy', version: 1 }))
        .status,
    ).toBe(403);
    expect((await s.api('get', '', 'driver')).status).toBe(403);
    const other = await shop();
    const foreign = await request(app)
      .get(`/api/v1/merchant/restaurants/${s.id}/orders/${o.id}`)
      .set('Authorization', other.staff.owner.bearer);
    expect(foreign.status).toBe(404);
    // Another restaurant's order through my restaurant's path.
    expect((await other.api('get', `/${o.id}`, 'owner')).status).toBe(404);

    await s.api('post', `/${o.id}/accept`, 'kitchen', { prepMinutes: 10, version: 1 });
    await s.api('post', `/${o.id}/status`, 'kitchen', { to: 'ready', version: 2 });
    const handover = await s.api('post', `/${o.id}/status`, 'kitchen', {
      to: 'picked_up',
      version: 3,
    });
    expect(handover.status).toBe(403);
    expect(handover.body).toMatchObject({ code: 'FORBIDDEN', permission: 'order.handover' });
  });

  it('cancelling an accepted order: managers with a reason; payment cancelled', async () => {
    const s = await shop();
    const o = await placeOrder(s, await customer());
    await s.api('post', `/${o.id}/accept`, 'kitchen', { prepMinutes: 10, version: 1 });
    expect(
      (
        await s.api('post', `/${o.id}/status`, 'cashier', {
          to: 'cancelled_by_restaurant',
          reason: 'kitchen_problem',
          version: 2,
        })
      ).body.permission,
    ).toBe('order.cancel');
    expect(
      (
        await s.api('post', `/${o.id}/status`, 'manager', {
          to: 'cancelled_by_restaurant',
          version: 2,
        })
      ).status,
    ).toBe(400);
    const res = await s.api('post', `/${o.id}/status`, 'manager', {
      to: 'cancelled_by_restaurant',
      reason: 'kitchen_problem',
      version: 2,
    });
    expect(res.body).toMatchObject({ status: 'cancelled_by_restaurant', version: 3 });
    expect((await paymentOf(o.id)).status).toBe('cancelled');
    // Nothing leaves a final state.
    const again = await s.api('post', `/${o.id}/status`, 'manager', { to: 'ready', version: 3 });
    expect(again.body.code).toBe('ORDER_TRANSITION_NOT_ALLOWED');
  });

  it('optimistic locking: two devices accept at once → one wins, the other gets the current state', async () => {
    const s = await shop();
    const o = await placeOrder(s, await customer());
    const [a, b] = await Promise.all([
      s.api('post', `/${o.id}/accept`, 'kitchen', { prepMinutes: 10, version: 1 }),
      s.api('post', `/${o.id}/accept`, 'cashier', { prepMinutes: 25, version: 1 }),
    ]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([200, 409]);
    const loser = a.status === 409 ? a : b;
    expect(loser.body).toMatchObject({
      code: 'ORDER_STATE_CONFLICT',
      current: { status: 'accepted', version: 2 },
    });
    const history = await infra.deps.db
      .select()
      .from(orderStatusHistory)
      .where(eq(orderStatusHistory.restaurantOrderId, o.id));
    expect(history.filter((h) => h.toStatus === 'accepted')).toHaveLength(1);
    // A stale version is refused too.
    const stale = await s.api('post', `/${o.id}/status`, 'kitchen', { to: 'ready', version: 1 });
    expect(stale.body.code).toBe('ORDER_STATE_CONFLICT');
  });

  it('an Idempotency-Key makes a repeated action return the stored answer', async () => {
    const s = await shop();
    const o = await placeOrder(s, await customer());
    const key = `accept-${uuidv7()}`;
    const send = () =>
      s
        .api('post', `/${o.id}/accept`, 'kitchen')
        .set('Idempotency-Key', key)
        .send({ prepMinutes: 10, version: 1 });
    const first = await send();
    const second = await send();
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(second.body.version).toBe(2);
  });
});

describe('orders · customer cancellation', () => {
  it('before acceptance only; only the customer who ordered; the COD place is freed', async () => {
    const s = await shop();
    const c = await customer();
    const o = await placeOrder(s, c);
    const stranger = await customer();
    expect((await stranger.call('post', `/orders/${o.id}/cancel`, {})).status).toBe(404);
    expect((await client().call('post', `/orders/${o.id}/cancel`, {})).status).toBe(401);

    const res = await c.call('post', `/orders/${o.id}/cancel`, {});
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'cancelled_by_customer', version: 2 });
    expect((await paymentOf(o.id)).status).toBe('cancelled');

    const accepted = await placeOrder(s, c);
    await s.api('post', `/${accepted.id}/accept`, 'kitchen', { prepMinutes: 10, version: 1 });
    const late = await c.call('post', `/orders/${accepted.id}/cancel`, {});
    expect(late.status).toBe(409);
    expect(late.body.code).toBe('ORDER_TRANSITION_NOT_ALLOWED');
  });

  it('a guest cancels by the verified phone that placed it', async () => {
    const s = await shop();
    const p = phone();
    const g = client({ guestPhone: p });
    const o = await placeOrder(s, g);
    const otherGuest = client({ guestPhone: phone() });
    await otherGuest.call('get', '/cart'); // CSRF cookie
    expect((await otherGuest.call('post', `/orders/${o.id}/cancel`, {})).status).toBe(404);
    const res = await g.call('post', `/orders/${o.id}/cancel`, {});
    expect(res.body.status).toBe('cancelled_by_customer');
    const [h] = await infra.deps.db
      .select()
      .from(orderStatusHistory)
      .where(
        and(
          eq(orderStatusHistory.restaurantOrderId, o.id),
          eq(orderStatusHistory.toStatus, 'cancelled_by_customer'),
        ),
      );
    expect(h).toMatchObject({ actorRole: 'guest', actorUserId: null });
  });

  it('cancel and accept at the same moment: exactly one wins', async () => {
    const s = await shop();
    const c = await customer();
    const o = await placeOrder(s, c);
    const [cancel, accept] = await Promise.all([
      c.call('post', `/orders/${o.id}/cancel`, { version: 1 }),
      s.api('post', `/${o.id}/accept`, 'kitchen', { prepMinutes: 10, version: 1 }),
    ]);
    expect([cancel.status, accept.status].sort()).toEqual([200, 409]);
    const row = await orderRow(o.id);
    expect(row.version).toBe(2);
    expect(['accepted', 'cancelled_by_customer']).toContain(row.status);
  });
});

describe('orders · lifecycle sweep (escalation, expiry, scheduled release)', () => {
  it('3 min → escalated once; 8 min → expired, payment cancelled; accepted orders untouched', async () => {
    const s = await shop();
    const c = await customer();
    const waiting = await placeOrder(s, c);
    const taken = await placeOrder(s, c);
    await s.api('post', `/${taken.id}/accept`, 'kitchen', { prepMinutes: 10, version: 1 });
    const placedAt = (await orderRow(waiting.id)).releasedAt!.getTime();

    await runOrderLifecycle(infra.deps.db, new Date(placedAt + 2 * 60_000));
    expect((await orderRow(waiting.id)).escalatedAt).toBeNull();

    await runOrderLifecycle(infra.deps.db, new Date(placedAt + 3 * 60_000 + 1000));
    const escalatedAt = (await orderRow(waiting.id)).escalatedAt;
    expect(escalatedAt).not.toBeNull();
    await runOrderLifecycle(infra.deps.db, new Date(placedAt + 4 * 60_000));
    expect((await orderRow(waiting.id)).escalatedAt).toEqual(escalatedAt);
    const escalations = await infra.deps.db
      .select()
      .from(outbox)
      .where(and(eq(outbox.aggregateId, waiting.id), eq(outbox.eventType, 'order.escalated')));
    expect(escalations).toHaveLength(1);

    await runOrderLifecycle(infra.deps.db, new Date(placedAt + 8 * 60_000 + 1000));
    const expired = await orderRow(waiting.id);
    expect(expired).toMatchObject({ status: 'expired', cancelReason: 'not_accepted' });
    expect((await paymentOf(waiting.id)).status).toBe('cancelled');
    expect((await orderRow(taken.id)).status).toBe('accepted');
    const mine = await c.call('get', `/checkouts/${waiting.checkoutId}`);
    expect(mine.body.orders[0]).toMatchObject({ status: 'expired', cancelReason: 'not_accepted' });
  });

  it('scheduled orders wait in "scheduled", are released at slot − prep − 10 min, then escalate from there', async () => {
    const s = await shop();
    const c = await customer();
    await c.call('get', '/cart');
    await c.call('post', '/cart/items', { itemId: s.dish.id });
    const slotRes = await c.call('get', `/cart/restaurants/${s.id}/slots?fulfilment=pickup`);
    expect(slotRes.status, JSON.stringify(slotRes.body)).toBe(200);
    const slot = slotRes.body.items[8] as string; // ~2 hours ahead
    const o = await placeOrder(s, c, 'pickup', { scheduledFor: slot });
    const row = await orderRow(o.id);
    expect(row.releasedAt).toBeNull();
    expect(
      (await s.api('get', '?status=scheduled')).body.items.map((x: { id: string }) => x.id),
    ).toContain(o.id);
    expect((await s.api('get', '')).body.items.map((x: { id: string }) => x.id)).not.toContain(
      o.id,
    );

    const releaseAt = Date.parse(slot) - (row.prepMinutes + 10) * 60_000;
    await runOrderLifecycle(infra.deps.db, new Date(releaseAt - 60_000));
    expect((await orderRow(o.id)).releasedAt).toBeNull();
    await runOrderLifecycle(infra.deps.db, new Date(releaseAt + 1000));
    const released = await orderRow(o.id);
    expect(released.releasedAt).not.toBeNull();
    expect(released.status).toBe('placed');
    const events = await infra.deps.db
      .select()
      .from(outbox)
      .where(and(eq(outbox.aggregateId, o.id), eq(outbox.eventType, 'order.released')));
    expect(events).toHaveLength(1);
    expect((await s.api('get', '')).body.items.map((x: { id: string }) => x.id)).toContain(o.id);

    // A scheduled order may also be accepted early: it is then ready for the slot.
    const early = await placeOrder(s, c, 'pickup', { scheduledFor: slot });
    const acc = await s.api('post', `/${early.id}/accept`, 'kitchen', {
      prepMinutes: 10,
      version: 1,
    });
    expect(acc.body.estimatedReadyAt).toBe(new Date(slot).toISOString());
  });
});

describe('orders · notifications and real-time', () => {
  it('escalation SMS goes to the owner and managers with a verified phone; sockets get the right payloads', async () => {
    const s = await shop();
    const c = await customer();
    const o = await placeOrder(s, c);
    const emitted: { room: string; event: string; payload: Record<string, unknown> }[] = [];
    const realtime: RealtimeEmitter = {
      emit: (room, event, payload) => emitted.push({ room, event, payload }),
      disconnect: () => undefined,
    };
    const sms = infra.deps.sms;
    const before = sms.sent.length;

    await s.api('post', `/${o.id}/reject`, 'manager', {
      reason: 'closing',
      note: 'intern',
      version: 1,
    });
    const [updated] = await infra.deps.db
      .select()
      .from(outbox)
      .where(and(eq(outbox.aggregateId, o.id), eq(outbox.eventType, 'order.updated')));
    await handleOrderEvent(
      {
        outboxId: updated!.id,
        aggregate: updated!.aggregate,
        aggregateId: updated!.aggregateId,
        eventType: updated!.eventType,
        payload: updated!.payload,
        occurredAt: updated!.createdAt.toISOString(),
      },
      { db: infra.deps.db, sms, realtime },
    );
    expect(emitted.map((e) => [e.room, e.event])).toEqual([
      [ROOMS.restaurant(s.id), 'order.updated'],
      [ROOMS.checkout(o.checkoutId), 'order.updated'],
    ]);
    expect(emitted[0]!.payload).toMatchObject({ note: 'intern', status: 'rejected' });
    expect(emitted[1]!.payload).not.toHaveProperty('note');
    expect(emitted[1]!.payload).toMatchObject({
      status: 'rejected',
      reason: 'closing',
      version: 2,
    });

    // Escalation: owner + manager (verified phones), not cashier/kitchen/driver.
    await handleOrderEvent(
      {
        outboxId: 0,
        aggregate: 'restaurant_order',
        aggregateId: o.id,
        eventType: 'order.escalated',
        payload: { restaurantId: s.id, orderId: o.id, orderNumber: 'X-1' },
        occurredAt: new Date().toISOString(),
      },
      { db: infra.deps.db, sms, realtime: null },
    );
    const texts = sms.sent.slice(before);
    expect(texts.map((m) => m.to).sort()).toEqual(
      [s.staff.owner.phone, s.staff.manager.phone].sort(),
    );
    expect(texts[0]!.text).toContain('X-1');
  });

  describe('Socket.IO rooms', () => {
    let server: HttpServer;
    let url: string;
    let emitter: RealtimeEmitter;
    const sockets: ClientSocket[] = [];

    beforeAll(async () => {
      server = createServer(app);
      attachRealtime(server, {
        db: infra.deps.db,
        redis: infra.deps.redis,
        tokens,
        access: createAccessService({ db: infra.deps.db, redis: infra.deps.redis }),
        origins: testConfig().corsOrigins,
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      url = `http://127.0.0.1:${(server.address() as AddressInfo).port}${RT_NAMESPACE}`;
      emitter = createRealtimeEmitter(infra.deps.redis.duplicate());
    });
    afterAll(async () => {
      for (const s of sockets) s.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    const connect = (opts: { token?: string; cookie?: string; origin?: string } = {}) =>
      new Promise<ClientSocket>((resolve, reject) => {
        const socket = ioClient(url, {
          path: RT_PATH,
          transports: ['websocket'],
          reconnection: false,
          ...(opts.token ? { auth: { token: opts.token } } : {}),
          extraHeaders: {
            ...(opts.cookie ? { cookie: opts.cookie } : {}),
            ...(opts.origin ? { origin: opts.origin } : {}),
          },
        });
        sockets.push(socket);
        socket.on('connect', () => resolve(socket));
        socket.on('connect_error', (err) => reject(err));
      });
    const join = (socket: ClientSocket, room: string) =>
      socket.emitWithAck('join', { room }) as Promise<{ ok: boolean; error?: string }>;
    const next = (socket: ClientSocket, event: string) =>
      new Promise<Record<string, unknown>>((resolve) => socket.once(event, resolve));
    const token = (bearer: string) => bearer.slice('Bearer '.length);

    it('no session or a foreign origin: refused', async () => {
      await expect(connect()).rejects.toThrow();
      const s = await shop();
      await expect(
        connect({ token: token(s.staff.kitchen.bearer), origin: 'https://evil.example' }),
      ).rejects.toThrow();
    });

    it('staff join their restaurant (drivers and other merchants cannot) and receive events via Redis', async () => {
      const s = await shop();
      const other = await shop();
      const kitchen = await connect({ token: token(s.staff.kitchen.bearer) });
      expect(await join(kitchen, ROOMS.restaurant(s.id))).toEqual({ ok: true });
      const driver = await connect({ token: token(s.staff.driver.bearer) });
      expect(await join(driver, ROOMS.restaurant(s.id))).toMatchObject({ ok: false });
      const stranger = await connect({ token: token(other.staff.owner.bearer) });
      expect(await join(stranger, ROOMS.restaurant(s.id))).toMatchObject({ ok: false });
      expect(await join(kitchen, 'admin:everything')).toMatchObject({ ok: false });

      const got = next(kitchen, 'order.placed');
      emitter.emit(ROOMS.restaurant(s.id), 'order.placed', { orderId: 'x', version: 1 });
      expect(await got).toMatchObject({ orderId: 'x', version: 1 });
    });

    it('customers and guests join only their own checkout', async () => {
      const s = await shop();
      const c = await customer();
      const o = await placeOrder(s, c);
      const mine = await connect({ token: token(await bearerFor(c.user.id)) });
      expect(await join(mine, ROOMS.checkout(o.checkoutId))).toEqual({ ok: true });
      const otherCustomer = await customer();
      const theirs = await connect({ token: token(await bearerFor(otherCustomer.user.id)) });
      expect(await join(theirs, ROOMS.checkout(o.checkoutId))).toMatchObject({ ok: false });

      const p = phone();
      const g = client({ guestPhone: p });
      const go = await placeOrder(s, g);
      const guest = await connect({ cookie: `rdk_guest=${g.jar.get('rdk_guest')}` });
      expect(await join(guest, ROOMS.checkout(go.checkoutId))).toEqual({ ok: true });
      expect(await join(guest, ROOMS.checkout(o.checkoutId))).toMatchObject({ ok: false });

      const got = next(mine, 'order.updated');
      emitter.emit(ROOMS.checkout(o.checkoutId), 'order.updated', {
        status: 'accepted',
        version: 2,
      });
      expect(await got).toMatchObject({ status: 'accepted', version: 2 });
    });
  });
});

describe('orders · admin cancel', () => {
  it('support cancels any unfinished order with a reason; audited', async () => {
    const s = await shop();
    const o = await placeOrder(s, await customer());
    await s.api('post', `/${o.id}/accept`, 'kitchen', { prepMinutes: 10, version: 1 });
    const admin = await user('support');
    const res = await request(app)
      .post(`/api/v1/admin/orders/${o.id}/cancel`)
      .set('Authorization', await bearerFor(admin.id, 'support'))
      .send({ reason: 'Customer complaint #123' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      status: 'cancelled_by_admin',
      cancelReason: 'Customer complaint #123',
    });
    const audits = await infra.deps.db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.entityId, o.id), inArray(auditLogs.action, ['order.cancel'])));
    expect(audits).toHaveLength(1);
    const noRight = await request(app)
      .post(`/api/v1/admin/orders/${o.id}/cancel`)
      .set('Authorization', s.staff.owner.bearer)
      .send({ reason: 'nope nope' });
    expect(noRight.status).toBe(403);
  });
});

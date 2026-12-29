import { and, asc, eq } from 'drizzle-orm';
import type { Express } from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { emitKitchenEvent } from '../../src/jobs/handlers/kitchen-events.handler.js';
import { restaurantOrders } from '../../src/models/orders.js';
import { outbox } from '../../src/models/platform.js';
import type { RealtimeEmitter } from '../../src/realtime/emitter.js';
import { canJoin, ROOMS } from '../../src/realtime/socket.js';
import { createAccessService, type AccessService } from '../../src/services/access.service.js';
import {
  createMembershipService,
  type MembershipService,
} from '../../src/services/membership.service.js';
import { createTokenService } from '../../src/services/token.service.js';
import { createOrderFixtures, type Shop } from '../helpers/order-fixtures.js';
import { startTestInfra, testConfig, type TestInfra } from '../helpers/test-app.js';

let infra: TestInfra;
let app: Express;
let memberships: MembershipService;
let access: AccessService;
const tokens = createTokenService(testConfig().auth.accessTokenSecret);

beforeAll(async () => {
  infra = await startTestInfra();
  app = infra.makeApp();
  access = createAccessService({ db: infra.deps.db, redis: infra.deps.redis });
  memberships = createMembershipService({ db: infra.deps.db, access });
});

afterAll(async () => {
  await infra?.stop();
});

const fx = createOrderFixtures(() => ({ infra, app, memberships }), tokens);
const { shop, customer, placeOrder, orderRow } = fx;
const M = '/api/v1/merchant';

/** A cookie session, like the tablet's browser. */
function browser() {
  const jar = new Map<string, string>();
  const call = async (method: 'get' | 'post' | 'patch' | 'delete', path: string, body?: object) => {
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

/** A kitchen screen of the shop, paired with a one-time code (F15). */
async function pairDevice(s: Shop) {
  const created = await request(app)
    .post(`${M}/restaurants/${s.id}/devices`)
    .set('Authorization', s.staff.manager.bearer)
    .send({ name: 'Køkken' });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const tablet = browser();
  await tablet.call('get', '/api/v1/me/session');
  const paired = await tablet.call('post', '/api/v1/auth/device/pair', {
    code: created.body.pairingCode,
  });
  expect(paired.status, JSON.stringify(paired.body)).toBe(200);
  const k = (path: string) => `${M}/restaurants/${s.id}/kitchen${path}`;
  return { ...tablet, userId: paired.body.user.id as string, k };
}

/** /merchant/restaurants/:id/kitchen as a staff role. */
const kitchenApi =
  (s: Shop, role: 'owner' | 'manager' | 'cashier' | 'kitchen' | 'driver' = 'kitchen') =>
  (method: 'get' | 'post' | 'delete', path: string, body?: object) => {
    const agent = request(app);
    const r = agent[method](`${M}/restaurants/${s.id}/kitchen${path}`).set(
      'Authorization',
      s.staff[role].bearer,
    );
    return body ? r.send(body) : r;
  };

async function accepted(s: Shop, fulfilment: 'pickup' | 'delivery', prepMinutes: number) {
  const o = await placeOrder(s, await customer(), fulfilment);
  const res = await kitchenApi(s)('post', `/orders/${o.id}/accept`, { prepMinutes, version: 1 });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return o;
}

const numbers = (body: { tickets: { orderNumber: string }[] }) =>
  body.tickets.map((t) => t.orderNumber);

describe('kitchen queue', () => {
  it('shows what to cook now, cancelled first, then by due time; hides the rest', async () => {
    const s = await shop('Queue Kitchen');
    const k = kitchenApi(s);

    const slow = await accepted(s, 'pickup', 90);
    const placed = await placeOrder(s, await customer(), 'pickup');
    const ready = await accepted(s, 'pickup', 10);
    const readyRow = await orderRow(ready.id);
    expect(
      (await k('post', `/orders/${ready.id}/status`, { to: 'ready', version: readyRow.version }))
        .status,
    ).toBe(200);
    const oldReady = await accepted(s, 'pickup', 10);
    await k('post', `/orders/${oldReady.id}/status`, {
      to: 'ready',
      version: (await orderRow(oldReady.id)).version,
    });
    await infra.deps.db
      .update(restaurantOrders)
      .set({ readyAt: new Date(Date.now() - 11 * 60_000) })
      .where(eq(restaurantOrders.id, oldReady.id));
    const scheduled = await placeOrder(s, await customer(), 'pickup');
    await infra.deps.db
      .update(restaurantOrders)
      .set({ releasedAt: null, scheduledFor: new Date(Date.now() + 3 * 3600_000) })
      .where(eq(restaurantOrders.id, scheduled.id));
    const rejected = await placeOrder(s, await customer(), 'pickup');
    await s.api('post', `/${rejected.id}/reject`, 'manager', { reason: 'too_busy', version: 1 });
    const cancelled = await accepted(s, 'pickup', 20);
    const cancel = await s.api('post', `/${cancelled.id}/status`, 'manager', {
      to: 'cancelled_by_restaurant',
      reason: 'kitchen_problem',
      version: (await orderRow(cancelled.id)).version,
    });
    expect(cancel.status, JSON.stringify(cancel.body)).toBe(200);

    const queue = await k('get', '/queue');
    expect(queue.status).toBe(200);
    expect(Date.parse(queue.body.serverTime)).toBeGreaterThan(Date.now() - 60_000);
    const num = async (o: { id: string }) => (await orderRow(o.id)).orderNumber;
    expect(numbers(queue.body)).toEqual([
      await num(cancelled),
      await num(ready),
      await num(placed),
      await num(slow),
    ]);
    const [first, second] = queue.body.tickets;
    expect(first).toMatchObject({
      status: 'cancelled_by_restaurant',
      cancelled: { reason: 'kitchen_problem', ackRequired: true },
    });
    expect(second).toMatchObject({ status: 'ready', cancelled: null });
    const slowTicket = queue.body.tickets[3];
    expect(Date.parse(slowTicket.dueAt) - Date.parse(slowTicket.acceptedAt)).toBe(90 * 60_000);
    expect(Date.parse(slowTicket.warnAt) - Date.parse(slowTicket.acceptedAt)).toBe(72 * 60_000);

    // Cashiers see it too; drivers do not.
    expect((await kitchenApi(s, 'cashier')('get', '/queue')).status).toBe(200);
    expect((await kitchenApi(s, 'driver')('get', '/queue')).status).toBe(403);
  });

  it('tickets carry no customer contact data, prices or internal notes', async () => {
    const s = await shop('Private Kitchen');
    const c = await customer();
    const o = await placeOrder(s, c, 'delivery');
    const queue = await kitchenApi(s)('get', '/queue');
    const ticket = await kitchenApi(s)('get', `/orders/${o.id}/ticket`);
    expect(ticket.status).toBe(200);
    const row = await orderRow(o.id);
    for (const body of [queue.body, ticket.body]) {
      const text = JSON.stringify(body);
      expect(text).not.toContain(c.user.phoneE164!);
      expect(text).not.toContain(row.contact.name);
      expect(text).not.toContain(row.address!.street);
      expect(text).not.toContain('Ore"');
    }
    expect(ticket.body).toMatchObject({
      orderNumber: row.orderNumber,
      fulfilment: 'delivery',
      items: [{ qty: 1, name: 'Ret', modifiers: [], doneAt: null }],
    });
    // Reprint of any order of the restaurant; another restaurant's order is not found.
    const other = await shop('Other Kitchen');
    expect((await kitchenApi(other)('get', `/orders/${o.id}/ticket`)).status).toBe(404);
  });
});

describe('kitchen actions', () => {
  it('accept and bump answer with the ticket; the counter keeps handover and cancel', async () => {
    const s = await shop('Bump Kitchen');
    const k = kitchenApi(s);
    const o = await placeOrder(s, await customer(), 'pickup');
    const acc = await k('post', `/orders/${o.id}/accept`, { prepMinutes: 15, version: 1 });
    expect(acc.body).toMatchObject({ status: 'accepted', version: 2 });
    expect(acc.body).not.toHaveProperty('contact');
    expect(
      (await k('post', `/orders/${o.id}/accept`, { prepMinutes: 15, version: 1 })).status,
    ).toBe(409);
    const prep = await k('post', `/orders/${o.id}/status`, { to: 'preparing', version: 2 });
    expect(prep.body).toMatchObject({ status: 'preparing', version: 3 });
    expect(
      (await k('post', `/orders/${o.id}/status`, { to: 'picked_up', version: 3 })).status,
    ).toBe(400);
    const ready = await k('post', `/orders/${o.id}/status`, { to: 'ready', version: 3 });
    expect(ready.body).toMatchObject({ status: 'ready' });
    expect(ready.body.readyAt).not.toBeNull();
  });

  it('item ticks: only while cooking, idempotent, undoable, own lines only, evented', async () => {
    const s = await shop('Tick Kitchen');
    const k = kitchenApi(s);
    const o = await placeOrder(s, await customer(), 'pickup');
    const itemId = (await k('get', `/orders/${o.id}/ticket`)).body.items[0].id as string;

    const early = await k('post', `/orders/${o.id}/items/${itemId}/done`);
    expect(early.status).toBe(409);
    expect(early.body.code).toBe('KITCHEN_ORDER_NOT_ACTIVE');

    await k('post', `/orders/${o.id}/accept`, { prepMinutes: 15, version: 1 });
    const done = await k('post', `/orders/${o.id}/items/${itemId}/done`);
    expect(done.status).toBe(200);
    const doneAt = done.body.items[0].doneAt as string;
    expect(doneAt).not.toBeNull();
    const again = await k('post', `/orders/${o.id}/items/${itemId}/done`);
    expect(again.body.items[0].doneAt).toBe(doneAt);
    const undone = await k('delete', `/orders/${o.id}/items/${itemId}/done`);
    expect(undone.body.items[0].doneAt).toBeNull();

    const events = await infra.deps.db
      .select({ type: outbox.eventType })
      .from(outbox)
      .where(eq(outbox.aggregateId, o.id))
      .orderBy(asc(outbox.id));
    const kitchenTypes = events.map((e) => e.type).filter((t) => t.startsWith('kitchen.'));
    expect(kitchenTypes).toEqual(['kitchen.item_done', 'kitchen.item_undone']);

    // A line of another order, or an unknown one, is not found.
    const other = await accepted(s, 'pickup', 15);
    expect((await k('post', `/orders/${other.id}/items/${itemId}/done`)).status).toBe(404);

    await k('post', `/orders/${o.id}/status`, {
      to: 'ready',
      version: (await orderRow(o.id)).version,
    });
    expect((await k('post', `/orders/${o.id}/items/${itemId}/done`)).status).toBe(409);
    expect(
      (await kitchenApi(s, 'driver')('post', `/orders/${o.id}/items/${itemId}/done`)).status,
    ).toBe(403);
  });

  it('a cancelled ticket stays until acknowledged once; active orders cannot be acknowledged', async () => {
    const s = await shop('Ack Kitchen');
    const k = kitchenApi(s);
    const o = await accepted(s, 'pickup', 15);
    const active = await k('post', `/orders/${o.id}/acknowledge`);
    expect(active.status).toBe(409);
    expect(active.body.code).toBe('KITCHEN_NOT_CANCELLED');

    await s.api('post', `/${o.id}/status`, 'manager', {
      to: 'cancelled_by_restaurant',
      reason: 'item_unavailable',
      version: 2,
    });
    expect((await k('get', '/queue')).body.tickets[0]).toMatchObject({ id: o.id });
    const ack = await k('post', `/orders/${o.id}/acknowledge`);
    expect(ack.status).toBe(200);
    expect(ack.body.cancelled).toBeNull();
    expect((await k('get', '/queue')).body.tickets).toEqual([]);
    expect((await k('post', `/orders/${o.id}/acknowledge`)).status).toBe(200);
    const acks = await infra.deps.db
      .select()
      .from(outbox)
      .where(and(eq(outbox.aggregateId, o.id), eq(outbox.eventType, 'kitchen.acknowledged')));
    expect(acks).toHaveLength(1);
  });
});

describe('kitchen screen logins (devices)', () => {
  it('use the kitchen display, the menu and their restaurant; nothing else', async () => {
    const s = await shop('Device Kitchen');
    const d = await pairDevice(s);
    const o = await placeOrder(s, await customer(), 'delivery');

    expect((await d.call('get', d.k('/queue'))).status).toBe(200);
    expect((await d.call('get', d.k(`/orders/${o.id}/ticket`))).status).toBe(200);
    const acc = await d.call('post', d.k(`/orders/${o.id}/accept`), {
      prepMinutes: 20,
      version: 1,
    });
    expect(acc.status, JSON.stringify(acc.body)).toBe(200);
    const itemId = acc.body.items[0].id as string;
    expect((await d.call('post', d.k(`/orders/${o.id}/items/${itemId}/done`))).status).toBe(200);
    expect((await d.call('delete', d.k(`/orders/${o.id}/items/${itemId}/done`))).status).toBe(200);
    expect(
      (await d.call('post', d.k(`/orders/${o.id}/status`), { to: 'preparing', version: 2 })).status,
    ).toBe(200);
    expect((await d.call('get', `${M}/me`)).status).toBe(200);
    expect((await d.call('get', `${M}/restaurants/${s.id}`)).status).toBe(200);
    expect((await d.call('get', `${M}/restaurants/${s.id}/menu`)).status).toBe(200);
    const soldOut = await d.call(
      'patch',
      `${M}/restaurants/${s.id}/menu/items/${s.dish.id}/availability`,
      { soldOutUntil: 'today' },
    );
    expect(soldOut.status, JSON.stringify(soldOut.body)).toBe(200);

    // The order screens with customer data, and everything else, are closed to devices.
    for (const [method, path] of [
      ['get', `${M}/restaurants/${s.id}/orders`],
      ['get', `${M}/restaurants/${s.id}/orders/${o.id}`],
      ['post', `${M}/restaurants/${s.id}/orders/${o.id}/status`],
      ['get', `${M}/restaurants/${s.id}/drivers`],
      ['get', `${M}/restaurants/${s.id}/payments/summary`],
    ] as const) {
      const res = await d.call(
        method,
        path,
        method === 'post' ? { to: 'ready', version: 3 } : undefined,
      );
      expect(res.status, path).toBe(403);
      expect(res.body.code, path).toBe('DEVICE_NOT_ALLOWED');
    }
    // Another restaurant stays invisible (404 before the device check).
    const other = await shop('Other Device Kitchen');
    expect((await d.call('get', `${M}/restaurants/${other.id}/kitchen/queue`)).status).toBe(404);
    expect((await d.call('get', `${M}/restaurants/${other.id}/orders`)).status).toBe(404);
  });

  it('sockets: devices join only the kitchen room; staff with order.read join both', async () => {
    const s = await shop('Socket Kitchen');
    const d = await pairDevice(s);
    const deps = { db: infra.deps.db, redis: null, tokens, access, origins: [] };
    const as = (userId: string) => ({
      auth: { userId, sessionId: 'x', mfa: false },
      guest: null,
    });
    expect(await canJoin(deps, as(d.userId), ROOMS.kitchen(s.id))).toBe(true);
    expect(await canJoin(deps, as(d.userId), ROOMS.restaurant(s.id))).toBe(false);
    expect(await canJoin(deps, as(s.staff.kitchen.id), ROOMS.kitchen(s.id))).toBe(true);
    expect(await canJoin(deps, as(s.staff.kitchen.id), ROOMS.restaurant(s.id))).toBe(true);
    expect(await canJoin(deps, as(s.staff.driver.id), ROOMS.kitchen(s.id))).toBe(false);
    const other = await shop('Other Socket Kitchen');
    expect(await canJoin(deps, as(d.userId), ROOMS.kitchen(other.id))).toBe(false);
  });

  it('kitchen room events: new, accepted (print), cancelled (ack); no customer data', async () => {
    const s = await shop('Event Kitchen');
    const c = await customer();
    const o = await placeOrder(s, c, 'delivery');
    const k = kitchenApi(s);
    await k('post', `/orders/${o.id}/accept`, { prepMinutes: 15, version: 1 });
    await s.api('post', `/${o.id}/status`, 'manager', {
      to: 'cancelled_by_restaurant',
      reason: 'kitchen_problem',
      note: 'Intern besked',
      version: 2,
    });
    const rows = await infra.deps.db
      .select()
      .from(outbox)
      .where(eq(outbox.aggregateId, o.id))
      .orderBy(asc(outbox.id));
    const emitted: { room: string; event: string; payload: Record<string, unknown> }[] = [];
    const realtime: RealtimeEmitter = {
      emit: (room, event, payload) => emitted.push({ room, event, payload }),
      disconnect: () => undefined,
    };
    for (const e of rows) {
      emitKitchenEvent(
        {
          outboxId: e.id,
          aggregate: e.aggregate,
          aggregateId: e.aggregateId,
          eventType: e.eventType,
          payload: e.payload,
          occurredAt: e.createdAt.toISOString(),
        },
        realtime,
      );
    }
    expect(emitted.map((e) => [e.room, e.event])).toEqual([
      [ROOMS.kitchen(s.id), 'order.placed'],
      [ROOMS.kitchen(s.id), 'order.accepted'],
      [ROOMS.kitchen(s.id), 'order.cancelled'],
    ]);
    expect(emitted[1]!.payload).toMatchObject({ autoPrint: true });
    expect(emitted[2]!.payload).toMatchObject({ ackRequired: true, reason: 'kitchen_problem' });
    const text = JSON.stringify(emitted);
    expect(text).not.toContain('Intern besked');
    expect(text).not.toContain(c.user.phoneE164!);
  });
});

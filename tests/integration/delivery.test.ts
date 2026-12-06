import { and, eq } from 'drizzle-orm';
import type { Express } from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { handleDeliveryEvent } from '../../src/jobs/handlers/delivery-events.handler.js';
import {
  deliveryAssignments,
  driverShifts,
  paymentTransactions,
} from '../../src/models/delivery.js';
import { outbox } from '../../src/models/platform.js';
import { customers } from '../../src/models/users.js';
import type { RealtimeEmitter } from '../../src/realtime/emitter.js';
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
let access: AccessService;
let memberships: MembershipService;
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
const { shop, customer, placeOrder, orderRow, paymentOf, user, bearerFor } = fx;

// ---------- helpers ----------

/** The driver app: /api/v1/delivery with the driver's bearer. */
const driverApi =
  (bearer: string) =>
  (method: 'get' | 'post', path: string, body?: object, headers: Record<string, string> = {}) => {
    let r = request(app)[method](`/api/v1/delivery${path}`).set('Authorization', bearer);
    for (const [k, v] of Object.entries(headers)) r = r.set(k, v);
    return body ? r.send(body) : r;
  };

/** A second driver in the shop's restaurant. */
async function extraDriver(s: Shop) {
  const u = await user('driver2', true);
  const merchantId = (await access.get(s.staff.owner.id))!.merchantId;
  const membershipId = await memberships.addMember({
    merchantId,
    userId: u.id,
    roles: [{ restaurantId: s.id, role: 'driver' }],
  });
  return { id: u.id, bearer: await bearerFor(u.id), membershipId };
}

/** A delivery order, accepted (and optionally ready). */
async function acceptedDelivery(s: Shop, opts: { ready?: boolean } = {}) {
  const c = await customer();
  const o = await placeOrder(s, c, 'delivery');
  const acc = await s.api('post', `/${o.id}/accept`, 'manager', { prepMinutes: 15, version: 1 });
  expect(acc.status, JSON.stringify(acc.body)).toBe(200);
  if (opts.ready) await markReady(s, o.id);
  return { o, c };
}

async function markReady(s: Shop, orderId: string) {
  const { version } = await orderRow(orderId);
  const res = await s.api('post', `/${orderId}/status`, 'kitchen', { to: 'ready', version });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

async function assign(
  s: Shop,
  orderId: string,
  driverUserId: string,
  role: 'manager' | 'cashier' = 'manager',
) {
  return s.api('post', `/${orderId}/assign`, role, { driverUserId });
}

/** Assigned → accepted → picked up → out for delivery. Returns the task id. */
async function onTheRoad(
  s: Shop,
  orderId: string,
  driverId = s.staff.driver.id,
  bearer = s.staff.driver.bearer,
) {
  const a = await assign(s, orderId, driverId);
  expect(a.status, JSON.stringify(a.body)).toBe(200);
  const id = a.body.assignment.id as string;
  const d = driverApi(bearer);
  expect((await d('post', `/tasks/${id}/accept`)).status).toBe(200);
  expect((await d('post', `/tasks/${id}/picked-up`)).status).toBe(200);
  expect((await d('post', `/tasks/${id}/out-for-delivery`)).status).toBe(200);
  return id;
}

// ---------- tests ----------

describe('delivery · the happy path', () => {
  it('shift → assign → accept → (not ready) → picked up → on the way → delivered with cash', async () => {
    const s = await shop();
    const { o, c } = await acceptedDelivery(s);
    const d = driverApi(s.staff.driver.bearer);

    // Not on shift yet: assigned with a warning.
    const a = await assign(s, o.id, s.staff.driver.id);
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    expect(a.body.warnings).toEqual(['DRIVER_NOT_ON_SHIFT']);
    const taskId = a.body.assignment.id as string;

    const shift = await d('post', '/shifts/start', { restaurantId: s.id });
    expect(shift.status).toBe(201);
    expect((await d('post', '/shifts/start', { restaurantId: s.id })).status).toBe(200); // already open
    const drivers = await request(app)
      .get(`/api/v1/merchant/restaurants/${s.id}/drivers?onShift=true`)
      .set('Authorization', s.staff.cashier.bearer);
    expect(drivers.status).toBe(200);
    expect(drivers.body.items).toEqual([
      expect.objectContaining({ userId: s.staff.driver.id, onShift: true, activeTasks: 1 }),
    ]);

    const list = await d('get', '/tasks');
    expect(list.body.items).toHaveLength(1);
    const task = list.body.items[0];
    expect(task).toMatchObject({
      id: taskId,
      status: 'assigned',
      restaurant: { id: s.id },
      order: { id: o.id, items: [{ name: 'Ret', qty: 1 }] },
      payment: { method: 'pay_on_delivery', status: 'unpaid', amountDueOre: 12900 },
    });
    expect(task.customer.phone).toMatch(/^\+45\d{8}$/);
    expect(task.navigation.google).toContain('destination=');

    expect((await d('post', `/tasks/${taskId}/accept`)).body.status).toBe('accepted');
    const early = await d('post', `/tasks/${taskId}/picked-up`);
    expect(early.body).toMatchObject({ code: 'ORDER_NOT_READY', status: 'accepted' });
    await markReady(s, o.id);
    expect((await d('post', `/tasks/${taskId}/picked-up`)).body.status).toBe('picked_up');

    const road = await d('post', `/tasks/${taskId}/out-for-delivery`);
    expect(road.body).toMatchObject({
      status: 'out_for_delivery',
      order: { status: 'out_for_delivery' },
    });
    const receipt = await c.call('get', `/checkouts/${o.checkoutId}`);
    expect(receipt.body.orders[0].status).toBe('out_for_delivery');

    // The merchant order shows the driver.
    const detail = await s.api('get', `/${o.id}`);
    expect(detail.body.delivery).toMatchObject({
      assignmentId: taskId,
      status: 'out_for_delivery',
      driver: { userId: s.staff.driver.id },
    });

    // Completion needs the collection; 130 kr in cash for 129 kr due: paid, +1 kr flagged.
    expect((await d('post', `/tasks/${taskId}/complete`, {})).status).toBe(400);
    const done = await d('post', `/tasks/${taskId}/complete`, {
      method: 'cash',
      collectedAmountOre: 13000,
    });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body).toMatchObject({ status: 'delivered', order: { status: 'completed' } });
    expect(done.body.customer.phone).toContain('••'); // masked once finished
    expect(done.body.navigation).toBeNull();

    const pay = await paymentOf(o.id);
    expect(pay).toMatchObject({
      status: 'paid',
      amountPaidOre: 12900,
      collectionMethod: 'cash',
      collectionDifferenceOre: 100,
      paidConfirmedBy: 'driver',
    });
    const [tx] = await infra.deps.db
      .select()
      .from(paymentTransactions)
      .where(eq(paymentTransactions.paymentId, pay.id));
    expect(tx).toMatchObject({ type: 'cash_collection', amountOre: 13000, shiftId: shift.body.id });

    // History; then the shift can end.
    const history = await d('get', '/tasks?status=history');
    expect(history.body.items.map((t: { id: string }) => t.id)).toEqual([taskId]);
    expect(history.body.items[0].address.houseNo).toBeDefined(); // < 24 h: still the full address
    expect((await d('post', `/shifts/${shift.body.id}/end`)).body.endedAt).not.toBeNull();
  });

  it('terminal payments carry the reference; prepaid is refused for unpaid orders', async () => {
    const s = await shop();
    const { o } = await acceptedDelivery(s, { ready: true });
    const id = await onTheRoad(s, o.id);
    const d = driverApi(s.staff.driver.bearer);
    expect(
      (await d('post', `/tasks/${id}/complete`, { method: 'prepaid', collectedAmountOre: 0 })).body
        .code,
    ).toBe('COLLECTION_REQUIRED');
    const ok = await d('post', `/tasks/${id}/complete`, {
      method: 'terminal',
      collectedAmountOre: 12900,
      terminalRef: 'TX-778899',
    });
    expect(ok.status).toBe(200);
    const pay = await paymentOf(o.id);
    expect(pay).toMatchObject({ collectionMethod: 'terminal', collectionDifferenceOre: 0 });
    const [tx] = await infra.deps.db
      .select()
      .from(paymentTransactions)
      .where(eq(paymentTransactions.paymentId, pay.id));
    expect(tx).toMatchObject({ type: 'terminal_collection', terminalRef: 'TX-778899' });
  });
});

describe('delivery · assignment rules', () => {
  it('only delivery orders that are accepted/preparing/ready; only drivers of the restaurant', async () => {
    const s = await shop();
    const other = await shop();
    const c = await customer();

    const pickup = await placeOrder(s, c, 'pickup');
    await s.api('post', `/${pickup.id}/accept`, 'manager', { prepMinutes: 10, version: 1 });
    expect((await assign(s, pickup.id, s.staff.driver.id)).body.code).toBe('ORDER_NOT_ASSIGNABLE');

    const placed = await placeOrder(s, await customer(), 'delivery');
    expect((await assign(s, placed.id, s.staff.driver.id)).body.code).toBe('ORDER_NOT_ASSIGNABLE');

    const { o } = await acceptedDelivery(s);
    expect((await assign(s, o.id, s.staff.cashier.id)).status).toBe(404); // not a driver
    expect((await assign(s, o.id, other.staff.driver.id)).status).toBe(404); // another shop
    expect((await assign(s, o.id, s.staff.driver.id, 'cashier')).status).toBe(200); // delivery.manage
    expect(
      (await s.api('post', `/${o.id}/assign`, 'kitchen', { driverUserId: s.staff.driver.id })).body,
    ).toMatchObject({ code: 'FORBIDDEN', permission: 'delivery.manage' });
  });

  it('re-assignment until the food leaves; unassign; one active assignment per order', async () => {
    const s = await shop();
    const second = await extraDriver(s);
    const { o } = await acceptedDelivery(s, { ready: true });

    const first = await assign(s, o.id, s.staff.driver.id);
    const again = await assign(s, o.id, s.staff.driver.id);
    expect(again.body.assignment.id).toBe(first.body.assignment.id); // same driver: no change
    const moved = await assign(s, o.id, second.id);
    expect(moved.status).toBe(200);
    const rows = await infra.deps.db
      .select()
      .from(deliveryAssignments)
      .where(eq(deliveryAssignments.restaurantOrderId, o.id));
    expect(rows.map((r) => r.status).sort()).toEqual(['assigned', 'unassigned']);
    // The first driver no longer sees it.
    expect((await driverApi(s.staff.driver.bearer)('get', '/tasks')).body.items).toEqual([]);

    expect((await s.api('post', `/${o.id}/unassign`)).body.status).toBe('unassigned');
    expect((await s.api('post', `/${o.id}/unassign`)).status).toBe(404);

    await onTheRoad(s, o.id, second.id, second.bearer);
    expect((await assign(s, o.id, s.staff.driver.id)).body.code).toBe('ORDER_NOT_ASSIGNABLE');
    expect((await s.api('post', `/${o.id}/unassign`)).body.code).toBe('ORDER_NOT_ASSIGNABLE');
  });
});

describe('delivery · isolation and offline replays', () => {
  it('drivers see and touch only their own tasks; others get 404', async () => {
    const s = await shop();
    const other = await shop();
    const second = await extraDriver(s);
    const { o } = await acceptedDelivery(s, { ready: true });
    const id = (await assign(s, o.id, s.staff.driver.id)).body.assignment.id as string;

    for (const bearer of [second.bearer, other.staff.driver.bearer]) {
      const d = driverApi(bearer);
      expect((await d('get', `/tasks/${id}`)).status).toBe(404);
      expect((await d('post', `/tasks/${id}/accept`)).status).toBe(404);
      expect((await d('get', '/tasks')).body.items).toEqual([]);
    }
    // Staff without a driver role cannot use the driver app at all; nor start a shift elsewhere.
    expect((await driverApi(s.staff.cashier.bearer)('get', '/tasks')).status).toBe(403);
    expect(
      (await driverApi(s.staff.driver.bearer)('post', '/shifts/start', { restaurantId: other.id }))
        .status,
    ).toBe(404);
  });

  it('a queued step replays with its Idempotency-Key; a stale version is a conflict', async () => {
    const s = await shop();
    const { o } = await acceptedDelivery(s, { ready: true });
    const id = (await assign(s, o.id, s.staff.driver.id)).body.assignment.id as string;
    const d = driverApi(s.staff.driver.bearer);

    const key = { 'Idempotency-Key': 'offline-accept-0001' };
    const first = await d('post', `/tasks/${id}/accept`, { version: 1 }, key);
    expect(first.body).toMatchObject({ status: 'accepted', version: 2 });
    const replay = await d('post', `/tasks/${id}/accept`, { version: 1 }, key);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(replay.body).toEqual(first.body);
    // The same step again without a key: harmless.
    expect((await d('post', `/tasks/${id}/accept`)).body.status).toBe('accepted');

    const stale = await d('post', `/tasks/${id}/picked-up`, { version: 1 });
    expect(stale.body).toMatchObject({
      code: 'ASSIGNMENT_STATE_CONFLICT',
      current: { status: 'accepted', version: 2 },
    });
    expect((await d('post', `/tasks/${id}/picked-up`, { version: 2 })).body.status).toBe(
      'picked_up',
    );
    // Steps out of order are refused.
    expect(
      (await d('post', `/tasks/${id}/complete`, { method: 'cash', collectedAmountOre: 1 })).body
        .code,
    ).toBe('ASSIGNMENT_STATE_CONFLICT');
  });
});

describe('delivery · failures', () => {
  it('failed → retry → delivered by another run', async () => {
    const s = await shop();
    const { o } = await acceptedDelivery(s, { ready: true });
    const id = await onTheRoad(s, o.id);
    const d = driverApi(s.staff.driver.bearer);

    expect((await d('post', `/tasks/${id}/fail`, { reason: 'other' })).status).toBe(400); // note
    const failed = await d('post', `/tasks/${id}/fail`, { reason: 'wrong_address' });
    expect(failed.body).toMatchObject({ status: 'failed', order: { status: 'delivery_failed' } });

    // Still on the restaurant's active list until decided.
    const active = await s.api('get', '');
    expect(active.body.items.map((x: { id: string }) => x.id)).toContain(o.id);
    expect((await s.api('post', `/${o.id}/delivery-retry`, 'cashier', {})).body.permission).toBe(
      'delivery.resolve',
    );

    const retried = await s.api('post', `/${o.id}/delivery-retry`, 'manager', {});
    expect(retried.status, JSON.stringify(retried.body)).toBe(200);
    expect(retried.body.status).toBe('ready');
    const id2 = await onTheRoad(s, o.id);
    expect(id2).not.toBe(id);
    const done = await d('post', `/tasks/${id2}/complete`, {
      method: 'cash',
      collectedAmountOre: 12900,
    });
    expect(done.body.order.status).toBe('completed');
  });

  it('failed → closed: payment uncollected, no-show counted, finished for good', async () => {
    const s = await shop();
    const { o, c } = await acceptedDelivery(s, { ready: true });
    const id = await onTheRoad(s, o.id);
    await driverApi(s.staff.driver.bearer)('post', `/tasks/${id}/fail`, { reason: 'no_answer' });

    const closed = await s.api('post', `/${o.id}/delivery-close`, 'manager', {});
    expect(closed.status, JSON.stringify(closed.body)).toBe(200);
    expect(closed.body.closedAt).not.toBeNull();
    expect((await paymentOf(o.id)).status).toBe('uncollected');
    const [cust] = await infra.deps.db
      .select()
      .from(customers)
      .where(eq(customers.userId, c.user.id));
    expect(cust!.noShowCount).toBe(1);

    const active = await s.api('get', '');
    expect(active.body.items.map((x: { id: string }) => x.id)).not.toContain(o.id);
    const completed = await s.api('get', '?status=completed');
    expect(completed.body.items.map((x: { id: string }) => x.id)).toContain(o.id);
    expect((await s.api('post', `/${o.id}/delivery-retry`, 'manager', {})).body.code).toBe(
      'ORDER_TRANSITION_NOT_ALLOWED',
    );
    expect((await s.api('post', `/${o.id}/delivery-close`, 'manager', {})).body.code).toBe(
      'ORDER_NOT_FAILED',
    );
  });
});

describe('delivery · when things change under the driver', () => {
  it('driver deactivated on the road: task unassigned, order back to ready, shift ended', async () => {
    const s = await shop();
    const { o } = await acceptedDelivery(s, { ready: true });
    await driverApi(s.staff.driver.bearer)('post', '/shifts/start', { restaurantId: s.id });
    const id = await onTheRoad(s, o.id);

    const owner = (await access.get(s.staff.owner.id))!;
    const driverMembership = (await access.get(s.staff.driver.id))!.membershipId;
    await memberships.deactivate(owner, driverMembership);

    const [a] = await infra.deps.db
      .select()
      .from(deliveryAssignments)
      .where(eq(deliveryAssignments.id, id));
    expect(a).toMatchObject({ status: 'unassigned', unassignReason: 'driver_deactivated' });
    expect((await orderRow(o.id)).status).toBe('ready');
    const open = await infra.deps.db
      .select()
      .from(driverShifts)
      .where(and(eq(driverShifts.driverUserId, s.staff.driver.id)));
    expect(open[0]!.endedBy).toBe('deactivated');
    const events = await infra.deps.db
      .select()
      .from(outbox)
      .where(and(eq(outbox.aggregateId, id), eq(outbox.eventType, 'delivery.unassigned')));
    expect(events).toHaveLength(1);
  });

  it('the restaurant cancels an assigned order: the driver is freed', async () => {
    const s = await shop();
    const { o } = await acceptedDelivery(s);
    const id = (await assign(s, o.id, s.staff.driver.id)).body.assignment.id as string;
    const { version } = await orderRow(o.id);
    const cancel = await s.api('post', `/${o.id}/status`, 'manager', {
      to: 'cancelled_by_restaurant',
      reason: 'kitchen_problem',
      version,
    });
    expect(cancel.status, JSON.stringify(cancel.body)).toBe(200);
    const [a] = await infra.deps.db
      .select()
      .from(deliveryAssignments)
      .where(eq(deliveryAssignments.id, id));
    expect(a).toMatchObject({ status: 'unassigned', unassignReason: 'order_cancelled' });
  });

  it('cannot end a shift while holding deliveries', async () => {
    const s = await shop();
    const d = driverApi(s.staff.driver.bearer);
    const shift = await d('post', '/shifts/start', { restaurantId: s.id });
    const { o } = await acceptedDelivery(s);
    await assign(s, o.id, s.staff.driver.id);
    expect((await d('post', `/shifts/${shift.body.id}/end`)).body).toMatchObject({
      code: 'ACTIVE_TASKS',
      count: 1,
    });
    expect((await d('get', '/shifts/current')).body.items).toHaveLength(1);
  });
});

describe('delivery · events', () => {
  it('delivery events go to the driver’s room and the restaurant room', () => {
    const emitted: { room: string; event: string }[] = [];
    const realtime: RealtimeEmitter = {
      emit: (room, event) => emitted.push({ room, event }),
      disconnect: () => undefined,
    };
    handleDeliveryEvent(
      {
        outboxId: 1,
        aggregate: 'delivery_assignment',
        aggregateId: 'a',
        eventType: 'delivery.assigned',
        payload: { driverUserId: 'd1', restaurantId: 'r1', orderId: 'o' },
        occurredAt: new Date().toISOString(),
      },
      { realtime },
    );
    expect(emitted).toEqual([
      { room: 'user:d1', event: 'delivery.assigned' },
      { room: 'restaurant:r1', event: 'delivery.assigned' },
    ]);
  });
});

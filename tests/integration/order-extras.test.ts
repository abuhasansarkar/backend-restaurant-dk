import { and, eq } from 'drizzle-orm';
import type { Express } from 'express';
import request from 'supertest';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AGE_RESTRICTED_SETTING } from '../../src/config/settings.js';
import { couponRedemptions, coupons } from '../../src/models/coupons.js';
import { deliveryAssignments } from '../../src/models/delivery.js';
import { loyaltyCards, loyaltyStamps } from '../../src/models/loyalty.js';
import { menuItems } from '../../src/models/menu.js';
import { restaurants } from '../../src/models/merchants.js';
import { orderMessages } from '../../src/models/messages.js';
import { checkouts, orderItems, restaurantOrders } from '../../src/models/orders.js';
import { appSettings, outbox } from '../../src/models/platform.js';
import { users } from '../../src/models/users.js';
import { createAccessService } from '../../src/services/access.service.js';
import {
  createMembershipService,
  type MembershipService,
} from '../../src/services/membership.service.js';
import { anonymiseUser, buildExport } from '../../src/services/privacy.service.js';
import { clearSettingsCache } from '../../src/services/settings.service.js';
import { createTokenService } from '../../src/services/token.service.js';
import { createOrderFixtures, type Client, type Shop } from '../helpers/order-fixtures.js';
import { startTestInfra, testConfig, type TestInfra } from '../helpers/test-app.js';

/** F33 delivery code, F34 changes to an order, F37 age limits, F38 chat, F40 stamp card, F41. */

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
type Role = 'owner' | 'manager' | 'cashier' | 'kitchen' | 'driver';

const merchant = (
  s: Shop,
  method: 'get' | 'post' | 'put' | 'patch',
  path: string,
  role: Role = 'manager',
  body?: object,
) => {
  const agent = request(app);
  const r = agent[method](`/api/v1/merchant/restaurants/${s.id}${path}`).set(
    'Authorization',
    s.staff[role].bearer,
  );
  return body ? r.send(body) : r;
};

async function allowAgeRestricted(on: boolean) {
  await infra.deps.db
    .insert(appSettings)
    .values({ key: AGE_RESTRICTED_SETTING, value: on ? 1 : 0 })
    .onConflictDoUpdate({ target: appSettings.key, set: { value: on ? 1 : 0 } });
  clearSettingsCache();
}

beforeEach(async () => {
  await infra.deps.redis.flushall();
  await allowAgeRestricted(false);
});

const dish = async (s: Shop, nameDa: string, basePriceOre: number, over: object = {}) =>
  (
    await infra.deps.db
      .insert(menuItems)
      .values({
        restaurantId: s.id,
        categoryId: s.dish.categoryId,
        nameDa,
        basePriceOre,
        allergensDeclaredAt: new Date(),
        ...over,
      })
      .returning()
  )[0]!;

const linesOf = (orderId: string) =>
  infra.deps.db
    .select()
    .from(orderItems)
    .where(eq(orderItems.restaurantOrderId, orderId))
    .orderBy(orderItems.sort);

const eventsOf = (aggregateId: string, eventType: string) =>
  infra.deps.db
    .select()
    .from(outbox)
    .where(and(eq(outbox.aggregateId, aggregateId), eq(outbox.eventType, eventType)));

/** The order as its customer sees it. */
async function mine(c: Client, orderId: string) {
  const { checkoutId } = await fx.orderRow(orderId);
  const res = await c.call('get', `/checkouts/${checkoutId}`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return (res.body.orders as { id: string }[]).find((o) => o.id === orderId) as unknown as {
    deliveryPin: string | null;
    unreadMessages: number;
    changes: { amountOre: number; lines: { kind: string }[] }[];
  };
}

/** Places an order with several lines: [itemId, qty][]. */
async function placeLines(
  s: Shop,
  c: Client,
  lines: [string, number][],
  extra: Record<string, unknown> = {},
) {
  await c.call('get', '/cart');
  for (const [itemId, qty] of lines) {
    const res = await c.call('post', '/cart/items', { itemId, qty });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
  }
  const res = await c.call(
    'post',
    '/checkouts',
    {
      groups: [
        { restaurantId: s.id, fulfilment: 'pickup', paymentMethod: 'pay_at_pickup', ...extra },
      ],
    },
    { 'Idempotency-Key': `extras-${uuidv7()}` },
  );
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return { id: res.body.orders[0].id as string, checkoutId: res.body.id as string };
}

/** The account is closed (F29) and its personal data removed. */
async function deleted(userId: string) {
  await infra.deps.db.update(users).set({ status: 'deleted' }).where(eq(users.id, userId));
  expect(await anonymiseUser(infra.deps.db, userId)).toBe(true);
}

describe('F33 · delivery code', () => {
  it('only the customer sees the code; the driver needs it or a reason; wrong tries are limited', async () => {
    const s = await fx.shop();
    const { o, c } = await fx.acceptedDelivery(s, { ready: true });
    const { deliveryPin } = await fx.orderRow(o.id);
    expect(deliveryPin).toMatch(/^\d{4}$/);
    expect((await mine(c, o.id)).deliveryPin).toBe(deliveryPin);

    const taskId = await fx.onTheRoad(s, o.id);
    const d = fx.driverApi(s.staff.driver.bearer);
    const task = await d('get', `/tasks/${taskId}`);
    expect(task.body).toMatchObject({ pinRequired: true, pinLocked: false });
    expect(JSON.stringify(task.body)).not.toContain(`"${deliveryPin}"`);
    // Nor does the restaurant see it.
    expect(JSON.stringify((await s.api('get', `/${o.id}`)).body)).not.toContain('deliveryPin');

    const wrong = deliveryPin === '0000' ? '1111' : '0000';
    const pay = { method: 'cash', collectedAmountOre: 12900 };
    for (let left = 4; left >= 0; left--) {
      const res = await d('post', `/tasks/${taskId}/complete`, { ...pay, pin: wrong });
      expect(res.status).toBe(left ? 422 : 409);
      expect(res.body.code).toBe(left ? 'DELIVERY_PIN_INVALID' : 'DELIVERY_PIN_LOCKED');
      if (left) expect(res.body.attemptsLeft).toBe(left);
    }
    // Even the right code is refused now; the order is still open and nothing was collected.
    const locked = await d('post', `/tasks/${taskId}/complete`, { ...pay, pin: deliveryPin });
    expect(locked.body.code).toBe('DELIVERY_PIN_LOCKED');
    expect((await fx.paymentOf(o.id)).status).toBe('unpaid');
    expect((await d('get', `/tasks/${taskId}`)).body.pinLocked).toBe(true);

    const done = await d('post', `/tasks/${taskId}/complete`, {
      ...pay,
      handover: 'customer_no_pin',
    });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    const [a] = await infra.deps.db
      .select()
      .from(deliveryAssignments)
      .where(eq(deliveryAssignments.id, taskId));
    expect(a).toMatchObject({ status: 'delivered', handover: 'customer_no_pin', pinAttempts: 5 });
    // The code is gone once the order has ended.
    expect((await mine(c, o.id)).deliveryPin).toBeNull();
  });

  it('the right code completes; pickup orders have none; an app without the field still works', async () => {
    const s = await fx.shop();
    const first = await fx.acceptedDelivery(s, { ready: true });
    const t1 = await fx.onTheRoad(s, first.o.id);
    const d = fx.driverApi(s.staff.driver.bearer);
    const { deliveryPin } = await fx.orderRow(first.o.id);
    const ok = await d('post', `/tasks/${t1}/complete`, {
      method: 'cash',
      collectedAmountOre: 12900,
      pin: deliveryPin,
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    // Pressing twice changes nothing.
    const twice = await d('post', `/tasks/${t1}/complete`, {
      method: 'cash',
      collectedAmountOre: 12900,
      pin: '0000',
    });
    expect(twice.status).toBe(200);

    const second = await fx.acceptedDelivery(s, { ready: true });
    const t2 = await fx.onTheRoad(s, second.o.id);
    expect(
      (await d('post', `/tasks/${t2}/complete`, { method: 'cash', collectedAmountOre: 12900 }))
        .status,
    ).toBe(200);
    const rows = await infra.deps.db
      .select({ id: deliveryAssignments.id, handover: deliveryAssignments.handover })
      .from(deliveryAssignments)
      .where(eq(deliveryAssignments.restaurantId, s.id));
    expect(Object.fromEntries(rows.map((r) => [r.id, r.handover]))).toEqual({
      [t1]: 'pin',
      [t2]: 'unconfirmed',
    });

    const pickup = await fx.placeOrder(s, await fx.customer());
    expect((await fx.orderRow(pickup.id)).deliveryPin).toBeNull();
  });
});

describe('F34 · the restaurant changes an order', () => {
  const change = (s: Shop, orderId: string, body: object, role: Role = 'manager') =>
    s.api('post', `/${orderId}/changes`, role, body);

  it('cash: lowers, removes and replaces lines; totals, VAT and the amount due follow', async () => {
    const s = await fx.shop();
    const cola = await dish(s, 'Cola', 2500, { vatRateBp: 1200 });
    const fries = await dish(s, 'Pomfritter', 4000);
    const salad = await dish(s, 'Salat', 6000);
    const c = await fx.customer();
    const { id, checkoutId } = await placeLines(s, c, [
      [s.dish.id, 2],
      [cola.id, 1],
      [fries.id, 1],
    ]);
    const before = await fx.orderRow(id);
    expect(before.totalOre).toBe(26500);
    const [main, drink, side] = (await linesOf(id)).map((l) => l.id) as [string, string, string];

    // A replacement needs the customer's yes.
    const body = {
      version: before.version,
      items: [
        { orderItemId: main, qty: 1 },
        { orderItemId: drink, qty: 0 },
        { orderItemId: side, replacement: { itemId: salad.id } },
      ],
    };
    const asked = await change(s, id, body);
    expect(asked.status).toBe(422);
    expect(asked.body.code).toBe('CUSTOMER_AGREEMENT_REQUIRED');
    expect((await fx.orderRow(id)).version).toBe(before.version);

    const res = await change(s, id, { ...body, customerAgreed: true }, 'cashier');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const after = await fx.orderRow(id);
    // 100 + salad at the price of the fries (never dearer).
    expect(after).toMatchObject({ itemsSubtotalOre: 14000, totalOre: 14000 });
    expect(after.version).toBe(before.version + 1);
    expect(after.vatBreakdown.map((v) => v.rateBp)).toEqual([2500]);
    expect(after.vatBreakdown.reduce((n, v) => n + v.vatOre, 0)).toBe(2800);
    expect((await fx.paymentOf(id)).amountDueOre).toBe(14000);
    const [co] = await infra.deps.db.select().from(checkouts).where(eq(checkouts.id, checkoutId));
    expect(co!.totalOre).toBe(14000);
    expect((await linesOf(id)).map((l) => [l.nameDa, l.qty, l.lineTotalOre])).toEqual([
      ['Ret', 1, 10000],
      ['Salat', 1, 4000],
    ]);
    expect(await eventsOf(id, 'order.changed')).toHaveLength(1);

    // The customer sees what changed.
    const { changes } = await mine(c, id);
    expect(changes).toHaveLength(1);
    expect(changes[0]!.lines.map((l) => l.kind)).toEqual(['reduced', 'removed', 'replaced']);
    expect(changes[0]!.amountOre).toBe(12500);
    // The same press again: the version is old.
    expect((await change(s, id, { ...body, customerAgreed: true })).status).toBe(409);
  });

  it('two people at once: one change wins, the other gets a conflict', async () => {
    const s = await fx.shop();
    const c = await fx.customer();
    const { id } = await placeLines(s, c, [[s.dish.id, 3]]);
    const { version } = await fx.orderRow(id);
    const [line] = await linesOf(id);
    const body = { version, items: [{ orderItemId: line!.id, qty: 2 }] };
    const both = await Promise.all([change(s, id, body), change(s, id, body, 'cashier')]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await fx.orderRow(id)).totalOre).toBe(20000);
  });

  it('a coupon stays, also below its minimum, and its redemption follows', async () => {
    const s = await fx.shop();
    await infra.deps.db.insert(coupons).values({
      restaurantId: s.id,
      code: 'TIPROCENT',
      type: 'percent',
      percent: 10,
      minSubtotalOre: 15000,
    });
    const c = await fx.customer();
    const { id } = await placeLines(s, c, [[s.dish.id, 2]], { couponCode: 'TIPROCENT' });
    expect(await fx.orderRow(id)).toMatchObject({ discountOre: 2000, totalOre: 18000 });
    const [line] = await linesOf(id);
    const { version } = await fx.orderRow(id);
    const res = await change(s, id, { version, items: [{ orderItemId: line!.id, qty: 1 }] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await fx.orderRow(id)).toMatchObject({ discountOre: 1000, totalOre: 9000 });
    const [r] = await infra.deps.db
      .select()
      .from(couponRedemptions)
      .where(eq(couponRedemptions.restaurantOrderId, id));
    expect(r!.discountOre).toBe(1000);
  });

  it('refuses: everything gone, more than ordered, foreign lines, unusable dishes, wrong people', async () => {
    const s = await fx.shop();
    const other = await fx.shop();
    const c = await fx.customer();
    const { id } = await placeLines(s, c, [[s.dish.id, 2]]);
    const { version } = await fx.orderRow(id);
    const [line] = await linesOf(id);
    const orderItemId = line!.id;
    const sold = await dish(s, 'Udsolgt', 100, { isAvailable: false });
    const beer = await dish(s, 'Øl', 100, { minAge: 18 });
    await allowAgeRestricted(true);
    const swap = (itemId: string) => ({
      version,
      customerAgreed: true,
      items: [{ orderItemId, replacement: { itemId } }],
    });
    const code = async (body: object, role: Role = 'manager') => {
      const res = await change(s, id, body, role);
      return [res.status, res.body.code];
    };
    expect(await code({ version, items: [{ orderItemId, qty: 0 }] })).toEqual([
      422,
      'ORDER_CHANGE_EMPTY',
    ]);
    expect(await code({ version, items: [{ orderItemId, qty: 2 }] })).toEqual([
      422,
      'ORDER_CHANGE_QTY',
    ]);
    expect(await code({ version, items: [{ orderItemId: uuidv7(), qty: 1 }] })).toEqual([
      404,
      'ORDER_LINE_NOT_FOUND',
    ]);
    for (const itemId of [sold.id, beer.id, other.dish.id, uuidv7()]) {
      expect(await code(swap(itemId))).toEqual([422, 'REPLACEMENT_UNAVAILABLE']);
    }
    expect((await code({ version, items: [] }))[0]).toBe(400);
    expect(
      (
        await code({ version, items: [{ orderItemId, qty: 1, replacement: { itemId: sold.id } }] })
      )[0],
    ).toBe(400);
    const good = { version, items: [{ orderItemId, qty: 1 }] };
    expect((await change(s, id, good, 'kitchen')).status).toBe(403);
    expect((await change(s, id, good, 'driver')).status).toBe(403);
    expect((await change(other, id, good)).status).toBe(404);
    expect((await fx.orderRow(id)).version).toBe(version);

    // After the food was handed over nothing can be changed.
    await s.api('post', `/${id}/accept`, 'manager', { prepMinutes: 15, version });
    await fx.markReady(s, id);
    const ready = await fx.orderRow(id);
    const out = await s.api('post', `/${id}/status`, 'manager', {
      to: 'picked_up',
      version: ready.version,
    });
    expect(out.status, JSON.stringify(out.body)).toBe(200);
    const now = await fx.orderRow(id);
    const late = await change(s, id, { version: now.version, items: good.items });
    expect([late.status, late.body.code]).toEqual([409, 'ORDER_NOT_CHANGEABLE']);
  });
});

describe('F37 · age limits', () => {
  it('off by default: shown with the limit but not orderable', async () => {
    const s = await fx.shop();
    const beer = await dish(s, 'Øl', 4000, { minAge: 18 });
    const [r] = await infra.deps.db
      .select({ slug: restaurants.slug })
      .from(restaurants)
      .where(eq(restaurants.id, s.id));
    const menu = await request(app).get(`/api/v1/restaurants/${r!.slug}/menu`);
    const item = (menu.body.categories as { items: { id: string; minAge: number | null }[] }[])
      .flatMap((k) => k.items)
      .find((i) => i.id === beer.id);
    expect(item?.minAge).toBe(18);
    expect((await request(app).get('/api/v1/status')).body.ageRestrictedOrdering).toBe(false);
    const c = await fx.customer();
    await c.call('get', '/cart');
    const add = await c.call('post', '/cart/items', { itemId: beer.id });
    expect(add.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(add.body)).toContain('AGE_RESTRICTED');
  });

  it('on: the customer confirms the age, and ID is checked at the counter and at the door', async () => {
    await allowAgeRestricted(true);
    const s = await fx.shop();
    const beer = await dish(s, 'Øl', 6000, { minAge: 18 });
    const cider = await dish(s, 'Cider', 6000, { minAge: 16 });
    const c = await fx.customer();
    await c.call('get', '/cart');
    await c.call('post', '/cart/items', { itemId: beer.id });
    await c.call('post', '/cart/items', { itemId: cider.id });
    const groups = [{ restaurantId: s.id, fulfilment: 'pickup', paymentMethod: 'pay_at_pickup' }];
    const quote = await c.call('post', '/checkouts/quote', {
      groups: [{ restaurantId: s.id, fulfilment: 'pickup' }],
    });
    expect(quote.status, JSON.stringify(quote.body)).toBe(200);
    expect(quote.body.groups[0].minAge).toBe(18);
    const place = (extra: object) =>
      c.call('post', '/checkouts', { groups, ...extra }, { 'Idempotency-Key': `age-${uuidv7()}` });
    const no = await place({});
    expect([no.status, no.body.code]).toEqual([422, 'AGE_CONFIRMATION_REQUIRED']);
    const yes = await place({ ageConfirmed: true });
    expect(yes.status, JSON.stringify(yes.body)).toBe(201);
    const id = yes.body.orders[0].id as string;
    const row = await fx.orderRow(id);
    expect(row.minAge).toBe(18);
    expect(row.ageConfirmedAt).toBeInstanceOf(Date);

    await s.api('post', `/${id}/accept`, 'manager', { prepMinutes: 15, version: 1 });
    await fx.markReady(s, id);
    const { version } = await fx.orderRow(id);
    const step = { to: 'picked_up', version };
    const unchecked = await s.api('post', `/${id}/status`, 'cashier', step);
    expect([unchecked.status, unchecked.body.code]).toEqual([422, 'ID_CHECK_REQUIRED']);
    const checked = await s.api('post', `/${id}/status`, 'cashier', { ...step, idChecked: true });
    expect(checked.status, JSON.stringify(checked.body)).toBe(200);

    // Delivery: never on the doorstep, never without ID.
    const c2 = await fx.customer();
    await c2.call('get', '/cart');
    await c2.call('post', '/cart/items', { itemId: beer.id });
    await c2.call('put', '/cart/address', { providerId: fx.HOME.id });
    const del = await c2.call(
      'post',
      '/checkouts',
      {
        ageConfirmed: true,
        groups: [{ restaurantId: s.id, fulfilment: 'delivery', paymentMethod: 'pay_on_delivery' }],
      },
      { 'Idempotency-Key': `age-${uuidv7()}` },
    );
    expect(del.status, JSON.stringify(del.body)).toBe(201);
    const orderId = del.body.orders[0].id as string;
    await s.api('post', `/${orderId}/accept`, 'manager', { prepMinutes: 15, version: 1 });
    await fx.markReady(s, orderId);
    const taskId = await fx.onTheRoad(s, orderId);
    const d = fx.driverApi(s.staff.driver.bearer);
    expect((await d('get', `/tasks/${taskId}`)).body.order.minAge).toBe(18);
    const pay = { method: 'cash', collectedAmountOre: 8900 };
    for (const body of [pay, { ...pay, idChecked: true, handover: 'left_at_door' }]) {
      const res = await d('post', `/tasks/${taskId}/complete`, body);
      expect([res.status, res.body.code]).toEqual([422, 'ID_CHECK_REQUIRED']);
    }
    const { deliveryPin } = await fx.orderRow(orderId);
    const ok = await d('post', `/tasks/${taskId}/complete`, {
      ...pay,
      idChecked: true,
      pin: deliveryPin,
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
  });
});

describe('F38 · order chat', () => {
  it('customer and restaurant write to each other; unread counts follow; others see nothing', async () => {
    const s = await fx.shop();
    const c = await fx.customer();
    const o = await fx.placeOrder(s, c);
    const path = `/orders/${o.id}/messages`;
    const empty = await c.call('get', path);
    expect(empty.body).toEqual({ open: true, closesAt: null, items: [] });

    const sent = await c.call('post', path, { text: '  Uden løg, tak  ' });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    expect(sent.body.items).toMatchObject([
      { from: 'customer', text: 'Uden løg, tak', readAt: null },
    ]);
    const [event] = await eventsOf(o.id, 'order.message');
    expect(event!.payload).toMatchObject({ sender: 'customer', firstUnread: true });
    expect(JSON.stringify(event!.payload)).not.toContain('løg');

    expect((await s.api('get', `/${o.id}`)).body.unreadMessages).toBe(1);
    const read = await s.api('get', `/${o.id}/messages`, 'cashier');
    expect(read.body.items).toHaveLength(1);
    expect((await s.api('get', `/${o.id}`)).body.unreadMessages).toBe(0);
    const reply = await s.api('post', `/${o.id}/messages`, 'cashier', { text: 'Det ordner vi' });
    expect(reply.status, JSON.stringify(reply.body)).toBe(201);
    expect((await mine(c, o.id)).unreadMessages).toBe(1);
    expect((await c.call('get', path)).body.items).toMatchObject([
      { from: 'customer', readAt: expect.any(String) },
      { from: 'restaurant', text: 'Det ordner vi' },
    ]);
    expect((await mine(c, o.id)).unreadMessages).toBe(0);

    expect((await c.call('post', path, { text: '   ' })).status).toBe(400);
    expect((await c.call('post', path, { text: 'x'.repeat(1001) })).status).toBe(400);
    const stranger = await fx.customer();
    expect((await stranger.call('get', path)).status).toBe(404);
    expect((await stranger.call('post', path, { text: 'hej' })).status).toBe(404);
    expect((await fx.client().call('get', path)).status).toBe(401);
    const other = await fx.shop();
    expect((await other.api('get', `/${o.id}/messages`)).status).toBe(404);
    expect((await s.api('get', `/${o.id}/messages`, 'kitchen')).status).toBe(403);
    expect((await s.api('get', `/${o.id}/messages`, 'driver')).status).toBe(403);
  });

  it('guests can write; a day after the order ended it is closed', async () => {
    const s = await fx.shop();
    const g = fx.client({ guestPhone: fx.phone() });
    const o = await fx.placeOrder(s, g);
    const path = `/orders/${o.id}/messages`;
    expect((await g.call('post', path, { text: 'Hej' })).status).toBe(201);
    await infra.deps.db
      .update(restaurantOrders)
      .set({ status: 'completed', closedAt: new Date(Date.now() - 25 * 3600_000) })
      .where(eq(restaurantOrders.id, o.id));
    const late = await g.call('post', path, { text: 'Hallo?' });
    expect([late.status, late.body.code]).toEqual([409, 'ORDER_CHAT_CLOSED']);
    expect((await g.call('get', path)).body).toMatchObject({ open: false, items: [{}] });
    // The restaurant no longer sees what the customer wrote.
    expect((await s.api('get', `/${o.id}/messages`)).body).toMatchObject({
      open: false,
      items: [],
    });
  });

  it('is in the data export and deleted with the account', async () => {
    const s = await fx.shop();
    const c = await fx.customer();
    const o = await fx.placeOrder(s, c);
    await c.call('post', `/orders/${o.id}/messages`, { text: 'Hemmelig besked' });
    const data = await buildExport(infra.deps.db, c.user.id, new Date());
    expect(JSON.stringify(data)).toContain('Hemmelig besked');
    await deleted(c.user.id);
    const rows = await infra.deps.db
      .select()
      .from(orderMessages)
      .where(eq(orderMessages.restaurantOrderId, o.id));
    expect(JSON.stringify(rows)).not.toContain('Hemmelig');
  });
});

describe('F40 · stamp card', () => {
  const program = (over: object = {}) => ({
    version: 0,
    active: true,
    ordersRequired: 2,
    minOrderOre: 5000,
    rewardType: 'fixed',
    rewardAmountOre: 3000,
    rewardValidDays: 30,
    ...over,
  });

  /** Placed, accepted, ready, paid and picked up. */
  async function completed(s: Shop, c: Client, extra: Record<string, unknown> = {}) {
    const o = await fx.placeOrder(s, c, 'pickup', extra);
    await s.api('post', `/${o.id}/accept`, 'manager', { prepMinutes: 15, version: 1 });
    await fx.markReady(s, o.id);
    const { version } = await fx.orderRow(o.id);
    const res = await s.api('post', `/${o.id}/status`, 'manager', { to: 'picked_up', version });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const row = await fx.orderRow(o.id);
    if (row.status !== 'completed') {
      const paid = await s.api('post', `/${o.id}/payment`, 'manager', {
        method: 'cash',
        amountOre: row.totalOre,
      });
      expect([200, 201, 404], JSON.stringify(paid.body)).toContain(paid.status);
    }
    return o.id;
  }

  it('is managed by the right people, checked and versioned', async () => {
    const s = await fx.shop();
    expect((await merchant(s, 'get', '/loyalty')).body).toEqual({
      program: null,
      stats: { customers: 0, rewardsEarned: 0, rewardsUsed: 0 },
    });
    for (const bad of [
      { ordersRequired: 1 },
      { rewardAmountOre: undefined },
      { rewardPercent: 10 },
      { rewardType: 'percent' },
      { rewardValidDays: 3 },
    ]) {
      expect((await merchant(s, 'put', '/loyalty', 'manager', program(bad))).status).toBe(400);
    }
    expect((await merchant(s, 'put', '/loyalty', 'cashier', program())).status).toBe(403);
    const made = await merchant(s, 'put', '/loyalty', 'manager', program());
    expect(made.status, JSON.stringify(made.body)).toBe(200);
    expect(made.body.program).toMatchObject({ version: 1, ordersRequired: 2 });
    const stale = await merchant(s, 'put', '/loyalty', 'owner', program());
    expect([stale.status, stale.body.code]).toEqual([409, 'VERSION_CONFLICT']);
    const [r] = await infra.deps.db
      .select({ slug: restaurants.slug })
      .from(restaurants)
      .where(eq(restaurants.id, s.id));
    const page = () => request(app).get(`/api/v1/restaurants/${r!.slug}`);
    expect((await page()).body.loyalty).toEqual({
      ordersRequired: 2,
      minOrderOre: 5000,
      reward: {
        type: 'fixed',
        amountOre: 3000,
        percent: null,
        maxDiscountOre: null,
        validDays: 30,
      },
    });
    await merchant(s, 'put', '/loyalty', 'manager', program({ version: 1, active: false }));
    expect((await page()).body.loyalty).toBeNull();
  });

  it('a full card becomes one personal coupon that only its owner can use, once', async () => {
    const s = await fx.shop();
    await merchant(s, 'put', '/loyalty', 'manager', program());
    const c = await fx.customer();
    await completed(s, c);
    const half = (await c.call('get', '/me/rewards')).body;
    expect(half.cards).toMatchObject([{ stamps: 1, ordersRequired: 2, rewardsEarned: 0 }]);
    expect(half.rewards).toEqual([]);
    const lastOrder = await completed(s, c);
    const full = (await c.call('get', '/me/rewards')).body;
    expect(full.cards).toMatchObject([{ stamps: 0, rewardsEarned: 1 }]);
    expect(full.rewards).toHaveLength(1);
    const { code, id } = full.rewards[0] as { code: string; id: string };
    expect(code).toMatch(/^KORT-[2-9A-HJ-NP-Z]{8}$/);
    expect(await eventsOf(id, 'loyalty.reward_earned')).toHaveLength(1);
    const [stamp] = await infra.deps.db
      .select()
      .from(loyaltyStamps)
      .where(eq(loyaltyStamps.restaurantOrderId, lastOrder));
    expect(stamp!.couponId).toBe(id);
    // The restaurant's own coupon list does not show personal codes.
    expect(JSON.stringify((await merchant(s, 'get', '/coupons')).body)).not.toContain(code);

    const thief = await fx.customer();
    await thief.call('get', '/cart');
    await thief.call('post', '/cart/items', { itemId: s.dish.id });
    const groups = [
      {
        restaurantId: s.id,
        fulfilment: 'pickup',
        paymentMethod: 'pay_at_pickup',
        couponCode: code,
      },
    ];
    const stolen = await thief.call(
      'post',
      '/checkouts',
      { groups },
      { 'Idempotency-Key': `card-${uuidv7()}` },
    );
    expect(stolen.status, JSON.stringify(stolen.body)).toBeGreaterThanOrEqual(400);

    const o = await fx.placeOrder(s, c, 'pickup', { couponCode: code });
    expect(await fx.orderRow(o.id)).toMatchObject({ discountOre: 3000, totalOre: 7000 });
    expect((await c.call('get', '/me/rewards')).body.rewards).toEqual([]);
    expect((await merchant(s, 'get', '/loyalty')).body.stats).toEqual({
      customers: 1,
      rewardsEarned: 1,
      rewardsUsed: 1,
    });
    // Export names the card; deleting the account removes it.
    expect(JSON.stringify(await buildExport(infra.deps.db, c.user.id, new Date()))).toContain(code);
    await deleted(c.user.id);
    expect(
      await infra.deps.db
        .select()
        .from(loyaltyCards)
        .where(eq(loyaltyCards.customerUserId, c.user.id)),
    ).toEqual([]);
  });

  it('no stamp for small orders, guests or a paused card', async () => {
    const s = await fx.shop();
    await merchant(s, 'put', '/loyalty', 'manager', program({ minOrderOre: 10001 }));
    const c = await fx.customer();
    await completed(s, c);
    await merchant(
      s,
      'put',
      '/loyalty',
      'manager',
      program({ version: 1, minOrderOre: 0, active: false }),
    );
    await completed(s, c);
    await merchant(s, 'put', '/loyalty', 'manager', program({ version: 2, minOrderOre: 0 }));
    await completed(s, fx.client({ guestPhone: fx.phone() }));
    const stamps = await infra.deps.db
      .select()
      .from(loyaltyStamps)
      .where(eq(loyaltyStamps.restaurantId, s.id));
    expect(stamps).toEqual([]);
    expect((await fx.client().call('get', '/me/rewards')).status).toBe(401);
  });
});

describe('F41 · all branches', () => {
  it('sums the branches of a person with the right to reports, and nothing else', async () => {
    const s = await fx.shop('Nord');
    const other = await fx.shop('Fremmed');
    const [south] = await infra.deps.db
      .insert(restaurants)
      .values({ merchantId: s.merchantId, name: 'Syd', slug: `syd-${uuidv7()}`, status: 'live' })
      .returning();
    const c = await fx.customer();
    const o = await fx.placeOrder(s, c);
    await fx.placeOrder(other, await fx.customer());
    await infra.deps.db
      .update(restaurantOrders)
      .set({ status: 'completed', closedAt: new Date() })
      .where(eq(restaurantOrders.id, o.id));
    const get = (bearer: string, query = '') =>
      request(app).get(`/api/v1/merchant/overview${query}`).set('Authorization', bearer);
    const res = await get(s.staff.owner.bearer);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.totals).toMatchObject({ orders: 1, completed: 1, grossOre: 10000 });
    const byId = Object.fromEntries(
      (res.body.restaurants as { id: string; grossOre: number }[]).map((r) => [r.id, r.grossOre]),
    );
    expect(byId).toEqual({ [s.id]: 10000, [south!.id]: 0 });
    // A manager of one branch sees that branch only.
    const mgr = await get(s.staff.manager.bearer);
    expect((mgr.body.restaurants as { id: string }[]).map((r) => r.id)).toEqual([s.id]);
    expect((await get(s.staff.cashier.bearer)).status).toBe(403);
    expect((await get(s.staff.owner.bearer, '?from=2026-02-01&to=2026-01-01')).status).toBe(400);
    expect((await request(app).get('/api/v1/merchant/overview')).status).toBe(401);
  });
});

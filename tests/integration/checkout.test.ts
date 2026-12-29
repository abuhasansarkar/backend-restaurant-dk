import { randomInt } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Express } from 'express';
import request from 'supertest';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FAKE_ADDRESSES } from '../../src/integrations/address/fake-address-provider.js';
import { cartItems } from '../../src/models/cart.js';
import type { GeoPoint } from '../../src/models/columns.js';
import { openingHours } from '../../src/models/hours.js';
import {
  menuCategories,
  menuItemAllergens,
  menuItemModifierGroups,
  menuItems,
  modifierGroups,
  modifierOptions,
} from '../../src/models/menu.js';
import { merchants, restaurants } from '../../src/models/merchants.js';
import {
  blockedPhones,
  checkouts,
  orderItemModifiers,
  orderItems,
  orderStatusHistory,
  payments,
  restaurantOrders,
} from '../../src/models/orders.js';
import { appSettings, idempotencyKeys, outbox } from '../../src/models/platform.js';
import { users } from '../../src/models/users.js';
import { SYSTEM_ACTOR } from '../../src/services/audit.service.js';
import { clearSettingsCache } from '../../src/services/settings.service.js';
import { createTokenService } from '../../src/services/token.service.js';
import { createZoneService } from '../../src/services/zone.service.js';
import { getPgErrorCode } from '../../src/utils/errors.js';
import { startTestInfra, testConfig, type TestInfra } from '../helpers/test-app.js';

let infra: TestInfra;
let app: Express;
const tokens = createTokenService(testConfig().auth.accessTokenSecret);

beforeAll(async () => {
  infra = await startTestInfra();
  app = infra.makeApp();
});

afterAll(async () => {
  await infra?.stop();
});

// ---------- fixtures ----------

/** Vestergade 10, Odense (fake provider). */
const HOME = FAKE_ADDRESSES.find((a) => a.street === 'Vestergade' && a.postcode === '5000')!;
const near = (p: GeoPoint, north: number): GeoPoint => ({
  lat: p.lat + north / 111_320,
  lng: p.lng,
});

let seq = 0;
const uniqueName = (base: string) => `${base} ${seq++}`;

/** A live restaurant 500 m from HOME: zone 3 km, 29 kr, min. 100 kr; open all day. */
async function shop(name: string) {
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
      slug: `checkout-${seq++}-${Date.now()}`,
      phone: '+4533123456',
      location: near(HOME.location, 500),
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
      minOrderOre: 10000,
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
  const item = async (nameDa: string, basePriceOre: number, vatRateBp = 2500) =>
    (
      await db
        .insert(menuItems)
        .values({
          restaurantId: r!.id,
          categoryId: cat!.id,
          nameDa,
          basePriceOre,
          vatRateBp,
          allergensDeclaredAt: new Date(),
        })
        .returning()
    )[0]!;
  const pizza = await item('Pizza', 8000);
  const cola = await item('Cola', 2500);
  await db.insert(menuItemAllergens).values([
    { restaurantId: r!.id, itemId: pizza.id, allergenCode: 'milk', level: 'contains' },
    { restaurantId: r!.id, itemId: pizza.id, allergenCode: 'gluten', level: 'may_contain' },
  ]);
  const [extras] = await db
    .insert(modifierGroups)
    .values({ restaurantId: r!.id, nameDa: 'Ekstra', minSelect: 0, maxSelect: 2 })
    .returning();
  const [cheese] = await db
    .insert(modifierOptions)
    .values({ restaurantId: r!.id, groupId: extras!.id, nameDa: 'Ost', priceDeltaOre: 1000 })
    .returning();
  await db
    .insert(menuItemModifierGroups)
    .values({ restaurantId: r!.id, itemId: pizza.id, groupId: extras!.id });
  await db.update(restaurants).set({ status: 'live' }).where(eq(restaurants.id, r!.id));
  return { ...r!, pizza, cola, cheese: cheese! };
}
type Shop = Awaited<ReturnType<typeof shop>>;

function client(opts: { bearer?: string; guestPhone?: string } = {}) {
  const jar = new Map<string, string>();
  const call = async (
    method: 'get' | 'post' | 'put' | 'delete',
    path: string,
    body?: object,
    headers: Record<string, string> = {},
  ) => {
    if (opts.guestPhone && !jar.has('rdk_guest')) {
      jar.set('rdk_guest', await tokens.signGuest({ phone: opts.guestPhone }));
    }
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

const phone = () => `+4560${String(randomInt(100_000, 999_999))}`;

async function customer(opts: { verified?: boolean } = {}) {
  const p = phone();
  const [user] = await infra.deps.db
    .insert(users)
    .values({
      email: `checkout-${Date.now()}-${seq++}@example.dk`,
      firstName: 'Karen',
      lastName: 'Kunde',
      phoneE164: p,
      phoneVerifiedAt: opts.verified === false ? null : new Date(),
    })
    .returning();
  const bearer = `Bearer ${await tokens.signAccess({ userId: user!.id, sessionId: uuidv7(), mfa: false })}`;
  return { user: user!, phone: p, ...client({ bearer }) };
}

type Client = ReturnType<typeof client>;

/** Two pizzas with cheese (2 × 90 kr) and a cola (25 kr) from each shop; the HOME address. */
async function fill(c: Client, ...shops: Shop[]) {
  await c.call('get', '/cart'); // CSRF cookie for cookie sessions (guests)
  for (const s of shops) {
    expect(
      (
        await c.call('post', '/cart/items', {
          itemId: s.pizza.id,
          optionIds: [s.cheese.id],
          qty: 2,
        })
      ).status,
    ).toBe(201);
    expect((await c.call('post', '/cart/items', { itemId: s.cola.id })).status).toBe(201);
  }
  expect((await c.call('put', '/cart/address', { providerId: HOME.id, floor: '2' })).status).toBe(
    200,
  );
}

const delivery = (s: Shop, extra: Record<string, unknown> = {}) => ({
  restaurantId: s.id,
  fulfilment: 'delivery',
  paymentMethod: 'pay_on_delivery',
  ...extra,
});
const pickup = (s: Shop, extra: Record<string, unknown> = {}) => ({
  restaurantId: s.id,
  fulfilment: 'pickup',
  paymentMethod: 'pay_at_pickup',
  ...extra,
});
const quoteGroups = (groups: Record<string, unknown>[]) =>
  groups.map(({ restaurantId, fulfilment, scheduledFor }) => ({
    restaurantId,
    fulfilment,
    ...(scheduledFor ? { scheduledFor } : {}),
  }));

const key = () => `test-${uuidv7()}`;
const place = (c: Client, body: object, k = key()) =>
  c.call('post', '/checkouts', body, { 'Idempotency-Key': k });

async function checkoutCount(where = sql`true`) {
  const [row] = await infra.deps.db
    .select({ n: sql<number>`count(*)::int` })
    .from(checkouts)
    .where(where);
  return row!.n;
}

// ---------- tests ----------

describe('checkout · placing', () => {
  it('two restaurants, delivery + pickup: quote = placed totals, orders, payments, snapshots, events', async () => {
    const a = await shop(uniqueName('Alfa Pizza'));
    const b = await shop(uniqueName('Beta Burger'));
    const c = await customer();
    await fill(c, a, b);
    const groups = [delivery(a, { note: 'Ring på' }), pickup(b)];

    const quote = await c.call('post', '/checkouts/quote', { groups: quoteGroups(groups) });
    expect(quote.status).toBe(200);
    expect(quote.body.orderable).toBe(true);
    const [qa, qb] = quote.body.groups;
    // 2 × (80 + 10) + 25 = 205 kr; delivery 29 kr.
    expect(qa).toMatchObject({
      itemsSubtotalOre: 20500,
      deliveryFeeOre: 2900,
      totalOre: 23400,
      paymentMethods: ['pay_on_delivery'],
    });
    expect(qa.vatBreakdown).toEqual([{ rateBp: 2500, grossOre: 23400, vatOre: 4680 }]);
    expect(qb).toMatchObject({ itemsSubtotalOre: 20500, deliveryFeeOre: 0, totalOre: 20500 });
    expect(quote.body.totalOre).toBe(43900);

    const res = await place(c, {
      groups: groups.map((g, i) => ({
        ...g,
        expectedTotalOre: quote.body.groups[i].totalOre,
      })),
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      contact: { name: 'Karen Kunde', phone: c.phone },
      totalOre: quote.body.totalOre,
    });
    const orders = res.body.orders as {
      id: string;
      orderNumber: string;
      restaurant: { id: string; cvr: string };
      fulfilment: string;
      status: string;
      totalOre: number;
      address: { floor: string } | null;
      note: string | null;
      payment: { method: string; status: string; amountDueOre: number };
      items: { nameDa: string; qty: number; allergens: object[]; options: { nameDa: string }[] }[];
    }[];
    expect(orders).toHaveLength(2);
    const oa = orders.find((o) => o.restaurant.id === a.id)!;
    const ob = orders.find((o) => o.restaurant.id === b.id)!;
    expect(oa).toMatchObject({
      orderNumber: 'AP-1001',
      fulfilment: 'delivery',
      status: 'placed',
      totalOre: 23400,
      note: 'Ring på',
      address: { street: HOME.street, floor: '2' },
      payment: { method: 'pay_on_delivery', status: 'unpaid', amountDueOre: 23400 },
    });
    expect(ob).toMatchObject({
      orderNumber: 'BB-1001',
      fulfilment: 'pickup',
      address: null,
      payment: { method: 'pay_at_pickup', status: 'unpaid', amountDueOre: 20500 },
    });
    expect(oa.restaurant.cvr).toMatch(/^\d{8}$/);
    const pizzaLine = oa.items.find((i) => i.nameDa === 'Pizza')!;
    expect(pizzaLine).toMatchObject({
      qty: 2,
      allergens: [
        { code: 'gluten', level: 'may_contain' },
        { code: 'milk', level: 'contains' },
      ],
    });
    expect(pizzaLine.options.map((o) => o.nameDa)).toEqual(['Ost']);

    // Database: commission 0, status history, payment rows, outbox events.
    const db = infra.deps.db;
    const rows = await db
      .select()
      .from(restaurantOrders)
      .where(eq(restaurantOrders.checkoutId, res.body.id));
    expect(rows.map((r) => r.marketplaceCommissionOre)).toEqual([0, 0]);
    const history = await db
      .select()
      .from(orderStatusHistory)
      .where(inArray(orderStatusHistory.restaurantOrderId, [oa.id, ob.id]));
    expect(history.map((h) => [h.toStatus, h.actorRole])).toEqual([
      ['placed', 'customer'],
      ['placed', 'customer'],
    ]);
    const events = await db
      .select()
      .from(outbox)
      .where(inArray(outbox.aggregateId, [oa.id, ob.id, res.body.id]));
    expect(events.map((e) => e.eventType).sort()).toEqual([
      'checkout.placed',
      'order.placed',
      'order.placed',
    ]);

    // The purchased groups left the cart.
    const cart = await c.call('get', '/cart');
    expect(cart.body.groups).toEqual([]);

    // The receipt, and the history.
    const got = await c.call('get', `/checkouts/${res.body.id}`);
    expect(got.status).toBe(200);
    expect(got.body).toEqual(res.body);
    const mine = await c.call('get', '/me/orders');
    expect(mine.status).toBe(200);
    expect(mine.body.items.map((x: { id: string }) => x.id)).toEqual([res.body.id]);
    expect(mine.body.nextCursor).toBeNull();

    // Somebody else cannot see it.
    const other = await customer();
    expect((await other.call('get', `/checkouts/${res.body.id}`)).status).toBe(404);
  });

  it('three restaurants → three orders; order numbers continue per restaurant', async () => {
    const shops = [
      await shop(uniqueName('Gamma')),
      await shop(uniqueName('Delta')),
      await shop(uniqueName('Epsilon')),
    ];
    const c = await customer();
    await fill(c, ...shops);
    const res = await place(c, { groups: shops.map((s) => pickup(s)) });
    expect(res.status).toBe(201);
    expect(res.body.orders).toHaveLength(3);
    const pays = await infra.deps.db
      .select()
      .from(payments)
      .where(
        inArray(
          payments.restaurantOrderId,
          res.body.orders.map((o: { id: string }) => o.id),
        ),
      );
    expect(pays).toHaveLength(3);
    for (const o of res.body.orders as { restaurant: { id: string }; id: string }[]) {
      expect(pays.find((p) => p.restaurantOrderId === o.id)!.restaurantId).toBe(o.restaurant.id);
    }

    const c2 = await customer();
    await fill(c2, shops[0]!);
    const second = await place(c2, { groups: [pickup(shops[0]!)] });
    expect(second.status).toBe(201);
    expect(second.body.orders[0].orderNumber).toMatch(/-1002$/);
  });

  it('all or nothing: one bad group → 422 per restaurant, nothing placed, cart unchanged', async () => {
    const good = await shop(uniqueName('Good'));
    const paused = await shop(uniqueName('Paused'));
    const c = await customer();
    await fill(c, good, paused);
    await infra.deps.db
      .update(restaurants)
      .set({ status: 'paused' })
      .where(eq(restaurants.id, paused.id));
    const res = await place(c, { groups: [delivery(good), delivery(paused)] });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('CHECKOUT_INVALID');
    expect(res.body.groups).toEqual([
      { restaurantId: paused.id, issues: [expect.objectContaining({ code: 'RESTAURANT_PAUSED' })] },
    ]);
    expect(await checkoutCount(eq(checkouts.customerId, c.user.id))).toBe(0);
    expect((await c.call('get', '/cart')).body.groups).toHaveLength(2);

    // The customer removes the bad group and orders the rest.
    const ok = await place(c, { groups: [delivery(good)] });
    expect(ok.status).toBe(201);
    expect((await c.call('get', '/cart')).body.groups).toHaveLength(1);
  });

  it('issues: below the minimum, no address, a restaurant not in the cart', async () => {
    const s = await shop(uniqueName('Min'));
    const elsewhere = await shop(uniqueName('Elsewhere'));
    const c = await customer();
    await c.call('post', '/cart/items', { itemId: s.cola.id });
    let res = await place(c, { groups: [delivery(s)] });
    expect(res.status).toBe(422);
    expect(res.body.groups[0].issues.map((i: { code: string }) => i.code)).toEqual([
      'ADDRESS_REQUIRED',
    ]);
    await c.call('put', '/cart/address', { providerId: HOME.id });
    res = await place(c, { groups: [delivery(s), pickup(elsewhere)] });
    expect(res.status).toBe(422);
    expect(res.body.groups).toEqual([
      {
        restaurantId: s.id,
        issues: [expect.objectContaining({ code: 'BELOW_MIN_ORDER', missingOre: 7500 })],
      },
      { restaurantId: elsewhere.id, issues: [{ code: 'NOT_IN_CART' }] },
    ]);
    // An empty cart.
    const empty = await customer();
    expect((await place(empty, { groups: [pickup(s)] })).body.code).toBe('CART_EMPTY');
  });

  it('prices come from the menu: a changed price → 409 PRICE_CHANGED, then the new total is accepted', async () => {
    const s = await shop(uniqueName('Price'));
    const c = await customer();
    await fill(c, s);
    const quote = await c.call('post', '/checkouts/quote', { groups: quoteGroups([pickup(s)]) });
    const seen = quote.body.groups[0].totalOre as number;
    await infra.deps.db
      .update(menuItems)
      .set({ basePriceOre: 9000 })
      .where(eq(menuItems.id, s.pizza.id));
    const k = key();
    const res = await place(c, { groups: [pickup(s, { expectedTotalOre: seen })] }, k);
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      code: 'PRICE_CHANGED',
      groups: [{ restaurantId: s.id, expectedTotalOre: seen, totalOre: seen + 2000 }],
    });
    // A failed attempt is not stored: the same key works with the confirmed total.
    const ok = await place(c, { groups: [pickup(s, { expectedTotalOre: seen + 2000 })] }, k);
    expect(ok.status).toBe(201);
    expect(ok.body.orders[0].totalOre).toBe(seen + 2000);
  });
});

describe('checkout · idempotency', () => {
  it('parallel duplicates → exactly one checkout; a retry replays the 201', async () => {
    const s = await shop(uniqueName('Parallel'));
    const c = await customer();
    await fill(c, s);
    const k = key();
    const body = { groups: [pickup(s)] };
    const results = await Promise.all(Array.from({ length: 20 }, () => place(c, body, k)));
    const statuses = results.map((r) => r.status);
    expect(statuses.filter((x) => x === 201).length).toBeGreaterThanOrEqual(1);
    expect(statuses.every((x) => [201, 409, 429].includes(x))).toBe(true);
    expect(await checkoutCount(eq(checkouts.customerId, c.user.id))).toBe(1);
    const created = results.find((r) => r.status === 201)!;
    for (const r of results.filter((x) => x.status === 201))
      expect(r.body.id).toBe(created.body.id);

    // Wait out the rate limit window for the replay check: use the stored response directly.
    await infra.deps.redis.del(`rl:checkout:place:u:${c.user.id}`);
    const replay = await place(c, body, k);
    expect(replay.status).toBe(201);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(replay.body.id).toBe(created.body.id);
    const recover = (caller: ReturnType<typeof client>) =>
      caller.call('get', '/checkouts/recover', undefined, { 'Idempotency-Key': k });
    expect((await recover(c)).body).toEqual({ checkoutId: created.body.id });
    expect((await recover(await customer())).body).toEqual({ checkoutId: null });

    const reused = await place(c, { groups: [delivery(s)] }, k);
    expect(reused.status).toBe(422);
    expect(reused.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('a key is required', async () => {
    const c = await customer();
    const res = await c.call('post', '/checkouts', { groups: [] });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    const short = await place(c, { groups: [] }, 'abc');
    expect(short.body.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
  });

  it('keys are per caller: two customers may use the same key', async () => {
    const s = await shop(uniqueName('Scope'));
    const k = key();
    for (const c of [await customer(), await customer()]) {
      await fill(c, s);
      expect((await place(c, { groups: [pickup(s)] }, k)).status).toBe(201);
    }
    const rows = await infra.deps.db
      .select()
      .from(idempotencyKeys)
      .where(eq(idempotencyKeys.key, k));
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.status === 'completed')).toBe(true);
  });
});

describe('checkout · who may order', () => {
  it('a customer without a verified phone, and an anonymous caller, are refused', async () => {
    const s = await shop(uniqueName('Phone'));
    const c = await customer({ verified: false });
    await fill(c, s);
    const res = await place(c, { groups: [pickup(s)] });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('PHONE_NOT_VERIFIED');
    const anon = client();
    await anon.call('post', '/cart/items', { itemId: s.cola.id });
    expect((await place(anon, { groups: [pickup(s)] })).body.code).toBe('PHONE_NOT_VERIFIED');
  });

  it('guest checkout: verified phone + cart cookie + a name; only that phone sees it', async () => {
    const s = await shop(uniqueName('Guest'));
    const p = phone();
    const g = client({ guestPhone: p });
    await fill(g, s);
    const noName = await place(g, { groups: [delivery(s)] });
    expect(noName.status).toBe(400);
    expect(noName.body.code).toBe('CONTACT_REQUIRED');
    const res = await place(g, { contact: { name: 'Gæst' }, groups: [delivery(s)] });
    expect(res.status).toBe(201);
    expect(res.body.contact).toEqual({ name: 'Gæst', phone: p });
    const [row] = await infra.deps.db.select().from(checkouts).where(eq(checkouts.id, res.body.id));
    expect(row!.customerId).toBeNull();
    const history = await infra.deps.db
      .select()
      .from(orderStatusHistory)
      .where(eq(orderStatusHistory.restaurantOrderId, res.body.orders[0].id));
    expect(history[0]).toMatchObject({ actorRole: 'guest', actorUserId: null });

    expect((await g.call('get', `/checkouts/${res.body.id}`)).status).toBe(200);
    const otherGuest = client({ guestPhone: phone() });
    expect((await otherGuest.call('get', `/checkouts/${res.body.id}`)).status).toBe(404);
    expect((await client().call('get', `/checkouts/${res.body.id}`)).status).toBe(401);
    // A guest has no saved addresses.
    await fill(g, s);
    const saved = await place(g, {
      contact: { name: 'Gæst' },
      addressId: uuidv7(),
      groups: [delivery(s)],
    });
    expect(saved.status).toBe(401);
  });

  it('COD limits: 2 open unpaid checkouts per phone; the first order at most 1,000 kr', async () => {
    const s = await shop(uniqueName('Limits'));
    const c = await customer();
    for (let i = 0; i < 2; i++) {
      await fill(c, s);
      expect((await place(c, { groups: [pickup(s)] })).status).toBe(201);
    }
    await fill(c, s);
    let res = await place(c, { groups: [pickup(s)] });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      code: 'COD_LIMIT_REACHED',
      reason: 'MAX_OPEN_ORDERS',
      max: 2,
    });

    // The same phone as a guest counts too.
    const g = client({ guestPhone: c.phone });
    await fill(g, s);
    res = await place(g, { contact: { name: 'Same' }, groups: [pickup(s)] });
    expect(res.body.reason).toBe('MAX_OPEN_ORDERS');

    // A finished order frees a place (and ends the first-order limit).
    const [one] = await infra.deps.db
      .select()
      .from(restaurantOrders)
      .where(eq(restaurantOrders.customerId, c.user.id))
      .limit(1);
    await infra.deps.db
      .update(restaurantOrders)
      .set({ status: 'completed' })
      .where(eq(restaurantOrders.id, one!.id));
    expect((await place(c, { groups: [pickup(s)] })).status).toBe(201);

    // First-time customer above 1,000 kr.
    const big = await customer();
    await big.call('post', '/cart/items', { itemId: s.pizza.id, qty: 13 });
    res = await place(big, { groups: [pickup(s)] });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ reason: 'FIRST_ORDER_MAX', maxOre: 100000, totalOre: 104000 });
    // The limit is a setting.
    await infra.deps.db
      .insert(appSettings)
      .values({ key: 'checkout.first_order_max_ore', value: 200000 })
      .onConflictDoUpdate({ target: appSettings.key, set: { value: 200000 } });
    clearSettingsCache();
    expect((await place(big, { groups: [pickup(s)] })).status).toBe(201);
    await infra.deps.db
      .delete(appSettings)
      .where(eq(appSettings.key, 'checkout.first_order_max_ore'));
    clearSettingsCache();
  });

  it('a blocked phone or account cannot order', async () => {
    const s = await shop(uniqueName('Blocked'));
    const c = await customer();
    await fill(c, s);
    await infra.deps.db.insert(blockedPhones).values({ phoneE164: c.phone, reason: 'no-shows' });
    expect((await place(c, { groups: [pickup(s)] })).body.code).toBe('CUSTOMER_BLOCKED');
    const d = await customer();
    await fill(d, s);
    await infra.deps.db.update(users).set({ status: 'blocked' }).where(eq(users.id, d.user.id));
    expect((await place(d, { groups: [pickup(s)] })).body.code).toBe('CUSTOMER_BLOCKED');
  });
});

describe('checkout · database guarantees', () => {
  it('marketplace commission can never be anything but 0; totals must add up', async () => {
    const s = await shop(uniqueName('Commission'));
    const c = await customer();
    await fill(c, s);
    const res = await place(c, { groups: [pickup(s)] });
    const id = res.body.orders[0].id as string;
    const fails = async (set: Partial<typeof restaurantOrders.$inferInsert>) => {
      try {
        await infra.deps.db.update(restaurantOrders).set(set).where(eq(restaurantOrders.id, id));
        return null;
      } catch (err) {
        return getPgErrorCode(err);
      }
    };
    expect(await fails({ marketplaceCommissionOre: 100 })).toBe('23514');
    expect(await fails({ totalOre: 1 })).toBe('23514');
    const items = await infra.deps.db
      .select()
      .from(orderItems)
      .where(eq(orderItems.restaurantOrderId, id));
    const mods = await infra.deps.db
      .select()
      .from(orderItemModifiers)
      .where(
        inArray(
          orderItemModifiers.orderItemId,
          items.map((i) => i.id),
        ),
      );
    expect(mods).toHaveLength(1);
    expect(items.reduce((sum, i) => sum + i.lineTotalOre, 0)).toBe(
      res.body.orders[0].itemsSubtotalOre,
    );
    // Lines bought are gone from the cart table too.
    const left = await infra.deps.db
      .select()
      .from(cartItems)
      .where(and(eq(cartItems.restaurantId, s.id)));
    expect(left.filter((l) => items.some((i) => i.itemId === l.itemId))).toHaveLength(0);
  });
});

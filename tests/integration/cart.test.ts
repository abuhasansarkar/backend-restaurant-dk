import { randomInt } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import type { Express } from 'express';
import request from 'supertest';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FAKE_ADDRESSES } from '../../src/integrations/address/fake-address-provider.js';
import { customerAddresses, postcodes } from '../../src/models/addresses.js';
import { cartItems, carts } from '../../src/models/cart.js';
import type { GeoPoint } from '../../src/models/columns.js';
import { openingHours, specialHours } from '../../src/models/hours.js';
import {
  itemVariants,
  menuCategories,
  menuItemModifierGroups,
  menuItems,
  modifierGroups,
  modifierOptions,
} from '../../src/models/menu.js';
import { merchants, restaurants } from '../../src/models/merchants.js';
import { appSettings } from '../../src/models/platform.js';
import { customers, users } from '../../src/models/users.js';
import { SYSTEM_ACTOR } from '../../src/services/audit.service.js';
import { cleanupExpiredCarts } from '../../src/services/cart.service.js';
import { clearSettingsCache } from '../../src/services/settings.service.js';
import { createTokenService } from '../../src/services/token.service.js';
import { createZoneService } from '../../src/services/zone.service.js';
import { toCopenhagenParts } from '../../src/utils/time.js';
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
const M_PER_DEG_LAT = 111_320;
const offset = (p: GeoPoint, north: number, east: number): GeoPoint => ({
  lat: p.lat + north / M_PER_DEG_LAT,
  lng: p.lng + east / (M_PER_DEG_LAT * Math.cos((p.lat * Math.PI) / 180)),
});

let seq = 0;

async function shop(
  name: string,
  opts: {
    at?: GeoPoint;
    status?: 'live' | 'draft';
    hours?: 'always' | 'closed-today' | 'lunch';
    delivery?: boolean;
    pickup?: boolean;
    zone?: { radiusM: number; deliveryFeeOre: number; minOrderOre: number };
  } = {},
) {
  const at = opts.at ?? offset(HOME.location, 500, 0);
  const [merchant] = await infra.deps.db
    .insert(merchants)
    .values({
      legalName: `${name} ApS`,
      cvr: String(randomInt(10_000_000, 99_999_999)),
      status: 'verified',
    })
    .returning();
  const [r] = await infra.deps.db
    .insert(restaurants)
    .values({
      merchantId: merchant!.id,
      name,
      slug: `cart-${seq++}-${Date.now()}`,
      location: at,
      addressStreet: 'Testvej 1',
      addressPostcode: '5000',
      addressCity: 'Odense C',
      deliveryEnabled: opts.delivery ?? true,
      pickupEnabled: opts.pickup ?? true,
    })
    .returning();
  const zone = opts.zone ?? { radiusM: 3000, deliveryFeeOre: 2900, minOrderOre: 10000 };
  await createZoneService({ db: infra.deps.db }).create(
    { restaurantId: r!.id, merchantId: merchant!.id },
    { kind: 'radius', name: 'Zone', ...zone, extraMinutes: 0, priority: 0, active: true },
    SYSTEM_ACTOR,
  );
  const hours = opts.hours ?? 'always';
  await infra.deps.db.insert(openingHours).values(
    [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({
      restaurantId: r!.id,
      weekday,
      opensAt: hours === 'lunch' ? '11:00' : '00:00',
      closesAt: hours === 'lunch' ? '14:00' : '24:00',
    })),
  );
  if (hours === 'closed-today') {
    await infra.deps.db.insert(specialHours).values({
      restaurantId: r!.id,
      date: toCopenhagenParts(new Date()).date,
      closed: true,
    });
  }

  // Menu: a pizza with sizes, optional toppings (max 2) and a required dressing; a cola.
  const db = infra.deps.db;
  const [cat] = await db
    .insert(menuCategories)
    .values({ restaurantId: r!.id, nameDa: 'Menu' })
    .returning();
  const item = async (nameDa: string, basePriceOre: number) =>
    (
      await db
        .insert(menuItems)
        .values({
          restaurantId: r!.id,
          categoryId: cat!.id,
          nameDa,
          basePriceOre,
          allergensDeclaredAt: new Date(),
        })
        .returning()
    )[0]!;
  const pizza = await item('Pizza', 8000);
  const cola = await item('Cola', 2500);
  const [normal, large] = await db
    .insert(itemVariants)
    .values([
      { restaurantId: r!.id, itemId: pizza.id, nameDa: 'Normal', priceOre: 8000, isDefault: true },
      { restaurantId: r!.id, itemId: pizza.id, nameDa: 'Stor', priceOre: 11000, sort: 1 },
    ])
    .returning();
  const [toppings, dressing] = await db
    .insert(modifierGroups)
    .values([
      { restaurantId: r!.id, nameDa: 'Topping', minSelect: 0, maxSelect: 2 },
      { restaurantId: r!.id, nameDa: 'Dressing', minSelect: 1, maxSelect: 1 },
    ])
    .returning();
  const [cheese, ham, bacon, garlic, chili] = await db
    .insert(modifierOptions)
    .values([
      { restaurantId: r!.id, groupId: toppings!.id, nameDa: 'Ost', priceDeltaOre: 1000 },
      { restaurantId: r!.id, groupId: toppings!.id, nameDa: 'Skinke', priceDeltaOre: 1500 },
      { restaurantId: r!.id, groupId: toppings!.id, nameDa: 'Bacon', priceDeltaOre: 1500 },
      { restaurantId: r!.id, groupId: dressing!.id, nameDa: 'Hvidløg', priceDeltaOre: 0 },
      { restaurantId: r!.id, groupId: dressing!.id, nameDa: 'Chili', priceDeltaOre: 500 },
    ])
    .returning();
  await db.insert(menuItemModifierGroups).values([
    { restaurantId: r!.id, itemId: pizza.id, groupId: toppings!.id },
    { restaurantId: r!.id, itemId: pizza.id, groupId: dressing!.id, sort: 1 },
  ]);
  await db
    .update(restaurants)
    .set({ status: opts.status ?? 'live' })
    .where(eq(restaurants.id, r!.id));
  return {
    ...r!,
    pizza,
    cola,
    normal: normal!,
    large: large!,
    o: { cheese: cheese!, ham: ham!, bacon: bacon!, garlic: garlic!, chili: chili! },
    toppings: toppings!,
    dressing: dressing!,
  };
}
type Shop = Awaited<ReturnType<typeof shop>>;

/** A client with a cookie jar (guest cart cookie, CSRF double submit) and optional Bearer. */
function client(bearer?: string) {
  const jar = new Map<string, string>();
  const call = async (
    method: 'get' | 'post' | 'patch' | 'put' | 'delete',
    path: string,
    body?: object,
    query?: Record<string, string>,
  ) => {
    let r = request(app)[method](`/api/v1${path}`);
    if (jar.size) r = r.set('Cookie', [...jar].map(([k, v]) => `${k}=${v}`).join('; '));
    if (jar.get('rdk_csrf')) r = r.set('x-csrf-token', jar.get('rdk_csrf')!);
    if (bearer) r = r.set('Authorization', bearer);
    if (query) r = r.query(query);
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

async function customer(label: string) {
  const [user] = await infra.deps.db
    .insert(users)
    .values({ email: `${label}-${Date.now()}-${seq++}@example.dk`, firstName: label })
    .returning();
  const bearer = `Bearer ${await tokens.signAccess({ userId: user!.id, sessionId: uuidv7(), mfa: false })}`;
  return { user: user!, ...client(bearer) };
}

const pizzaBody = (s: Shop, extra: Record<string, unknown> = {}) => ({
  itemId: s.pizza.id,
  optionIds: [s.o.garlic.id],
  ...extra,
});

type Group = {
  restaurant: { id: string; name: string };
  fulfilment: string;
  lines: {
    id: string;
    qty: number;
    unitPriceOre: number | null;
    lineTotalOre: number;
    available: boolean;
    note: string | null;
  }[];
  subtotalOre: number;
  deliveryFeeOre: number;
  totalOre: number;
  issues: {
    code: string;
    lineId?: string;
    reason?: string;
    missingOre?: number;
    blocking: boolean;
  }[];
  orderable: boolean;
};
const groupOf = (body: { groups: Group[] }, s: Shop) =>
  body.groups.find((g) => g.restaurant.id === s.id)!;
const codes = (g: Group) => g.issues.map((i) => i.code);

// ---------- tests ----------

describe('cart · lines and pricing', () => {
  it('a guest gets a cart cookie; identical lines merge; price = variant + options, × qty', async () => {
    const s = await shop('Pricing');
    const g = client();
    const empty = await g.call('get', '/cart');
    expect(empty.status).toBe(200);
    expect(empty.body).toMatchObject({ groups: [], totalOre: 0, orderable: false });
    expect(g.jar.has('rdk_cart')).toBe(false);

    const first = await g.call('post', '/cart/items', pizzaBody(s));
    expect(first.status).toBe(201);
    expect(g.jar.get('rdk_cart')).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    // The default variant (Normal) applies.
    expect(groupOf(first.body, s).lines[0]).toMatchObject({ qty: 1, unitPriceOre: 8000 });

    const again = await g.call('post', '/cart/items', pizzaBody(s, { qty: 2 }));
    expect(groupOf(again.body, s).lines).toHaveLength(1);
    expect(groupOf(again.body, s).lines[0]!.qty).toBe(3);

    // Large + cheese + ham + chili, × 2 = (11000 + 1000 + 1500 + 500) × 2.
    const big = await g.call('post', '/cart/items', {
      itemId: s.pizza.id,
      variantId: s.large.id,
      optionIds: [s.o.ham.id, s.o.chili.id, s.o.cheese.id],
      qty: 2,
    });
    const group = groupOf(big.body, s);
    expect(group.lines).toHaveLength(2);
    expect(group.lines[1]).toMatchObject({ unitPriceOre: 14000, lineTotalOre: 28000 });
    expect(group.subtotalOre).toBe(3 * 8000 + 28000);
    // Option order does not matter: the same configuration merges.
    const same = await g.call('post', '/cart/items', {
      itemId: s.pizza.id,
      variantId: s.large.id,
      optionIds: [s.o.chili.id, s.o.cheese.id, s.o.ham.id],
    });
    expect(groupOf(same.body, s).lines[1]!.qty).toBe(3);
    // A note makes it a separate line; an empty note does not.
    const noted = await g.call('post', '/cart/items', pizzaBody(s, { note: 'Uden løg' }));
    expect(groupOf(noted.body, s).lines).toHaveLength(3);
    const blank = await g.call('post', '/cart/items', pizzaBody(s, { note: '  ' }));
    expect(groupOf(blank.body, s).lines[0]!.qty).toBe(4);
  });

  it('enforces the modifier rules and the menu', async () => {
    const s = await shop('Rules');
    const other = await shop('Other menu');
    const g = client();
    const add = (body: object) => g.call('post', '/cart/items', body);
    const noDressing = await add({ itemId: s.pizza.id, optionIds: [] });
    expect(noDressing.status).toBe(400);
    expect(noDressing.body).toMatchObject({
      code: 'MODIFIER_RULE_VIOLATION',
      reason: 'GROUP_MIN',
      groupId: s.dressing.id,
    });
    const tooMany = await add(
      pizzaBody(s, { optionIds: [s.o.garlic.id, s.o.cheese.id, s.o.ham.id, s.o.bacon.id] }),
    );
    expect(tooMany.body).toMatchObject({ reason: 'GROUP_MAX', groupId: s.toppings.id });
    expect((await add({ itemId: s.cola.id, optionIds: [s.o.cheese.id] })).body.reason).toBe(
      'OPTION_NOT_ALLOWED',
    );
    expect((await add(pizzaBody(s, { optionIds: [other.o.garlic.id] }))).body.reason).toBe(
      'OPTION_REMOVED',
    );
    const foreignVariant = await add(pizzaBody(s, { variantId: other.large.id }));
    expect(foreignVariant.status).toBe(409);
    expect(foreignVariant.body).toMatchObject({
      code: 'ITEM_UNAVAILABLE',
      reason: 'VARIANT_REMOVED',
    });
    expect((await add({ itemId: uuidv7() })).body.code).toBe('ITEM_NOT_FOUND');

    await infra.deps.db
      .update(modifierOptions)
      .set({ isAvailable: false })
      .where(eq(modifierOptions.id, s.o.chili.id));
    expect((await add(pizzaBody(s, { optionIds: [s.o.chili.id] }))).body.reason).toBe(
      'OPTION_UNAVAILABLE',
    );
    await infra.deps.db
      .update(menuItems)
      .set({ soldOutUntil: new Date(Date.now() + 3600_000) })
      .where(eq(menuItems.id, s.cola.id));
    const soldOut = await add({ itemId: s.cola.id });
    expect(soldOut.status).toBe(409);
    expect(soldOut.body).toMatchObject({ code: 'ITEM_UNAVAILABLE', reason: 'SOLD_OUT' });
    const draft = await shop('Draft', { status: 'draft' });
    expect((await add({ itemId: draft.cola.id })).status).toBe(404);
  });

  it('update quantity and note (merging into an identical line); remove lines and groups', async () => {
    const s = await shop('Edit');
    const g = client();
    await g.call('post', '/cart/items', pizzaBody(s, { qty: 2 }));
    const res = await g.call('post', '/cart/items', pizzaBody(s, { note: 'Ekstra sprød' }));
    const [plain, crispy] = groupOf(res.body, s).lines;
    const qty = await g.call('patch', `/cart/items/${plain!.id}`, { qty: 5 });
    expect(groupOf(qty.body, s).lines[0]!.qty).toBe(5);
    // Clearing the note makes the second line identical to the first: they merge.
    const merged = await g.call('patch', `/cart/items/${crispy!.id}`, { note: null });
    expect(groupOf(merged.body, s).lines).toEqual([
      expect.objectContaining({ id: plain!.id, qty: 6 }),
    ]);
    expect((await g.call('patch', `/cart/items/${plain!.id}`, { qty: 100 })).status).toBe(400);

    await g.call('post', '/cart/items', { itemId: s.cola.id });
    const removed = await g.call('delete', `/cart/items/${plain!.id}`);
    expect(groupOf(removed.body, s).lines).toHaveLength(1);
    const gone = await g.call('delete', `/cart/restaurants/${s.id}`);
    expect(gone.body.groups).toEqual([]);
    expect((await g.call('delete', `/cart/restaurants/${s.id}`)).status).toBe(404);
  });

  it('limits: 3 restaurants (configurable), 50 lines, 99 per line', async () => {
    const shops = [await shop('L1'), await shop('L2'), await shop('L3'), await shop('L4')];
    const g = client();
    for (const s of shops.slice(0, 3)) {
      expect((await g.call('post', '/cart/items', { itemId: s.cola.id })).status).toBe(201);
    }
    const fourth = await g.call('post', '/cart/items', { itemId: shops[3]!.cola.id });
    expect(fourth.status).toBe(409);
    expect(fourth.body).toMatchObject({ code: 'CART_RESTAURANT_LIMIT', max: 3 });
    // More from a restaurant already in the cart is fine.
    expect((await g.call('post', '/cart/items', { itemId: shops[0]!.cola.id })).status).toBe(201);

    await infra.deps.db
      .insert(appSettings)
      .values({ key: 'checkout.max_restaurants', value: 2 })
      .onConflictDoUpdate({ target: appSettings.key, set: { value: 2 } });

    clearSettingsCache();
    try {
      const h = client();
      await h.call('post', '/cart/items', { itemId: shops[0]!.cola.id });
      await h.call('post', '/cart/items', { itemId: shops[1]!.cola.id });
      const third = await h.call('post', '/cart/items', { itemId: shops[2]!.cola.id });
      expect(third.body).toMatchObject({ code: 'CART_RESTAURANT_LIMIT', max: 2 });
    } finally {
      await infra.deps.db
        .delete(appSettings)
        .where(eq(appSettings.key, 'checkout.max_restaurants'));
      clearSettingsCache();
    }

    const q = client();
    await q.call('post', '/cart/items', { itemId: shops[0]!.cola.id, qty: 98 });
    expect(
      (await q.call('post', '/cart/items', { itemId: shops[0]!.cola.id, qty: 2 })).body.code,
    ).toBe('CART_QTY_LIMIT');
    for (let i = 1; i < 50; i++) {
      expect(
        (await q.call('post', '/cart/items', { itemId: shops[0]!.cola.id, note: `#${i}` })).status,
      ).toBe(201);
    }
    const line51 = await q.call('post', '/cart/items', { itemId: shops[0]!.cola.id, note: '#50' });
    expect(line51.body.code).toBe('CART_LINE_LIMIT');
  });
});

describe('cart · issues (F12 §9 with three restaurants)', () => {
  it('delivery, pickup and out-of-zone groups; fixes by switching mode and adding items', async () => {
    const near = await shop('Near'); // 500 m from home, 3 km zone, min 100 kr
    const pickupOnly = await shop('Pickup only', { delivery: false });
    const far = await shop('Far', {
      at: offset(HOME.location, 6000, 0),
      zone: { radiusM: 2000, deliveryFeeOre: 3900, minOrderOre: 0 },
    });
    const g = client();
    await g.call('post', '/cart/items', pizzaBody(near));
    await g.call('post', '/cart/items', { itemId: pickupOnly.cola.id });
    let res = await g.call('post', '/cart/items', { itemId: far.cola.id });

    // No address yet: delivery groups need one; the pickup-only restaurant defaults to pickup.
    expect(codes(groupOf(res.body, near))).toEqual(['ADDRESS_REQUIRED']);
    expect(groupOf(res.body, pickupOnly)).toMatchObject({ fulfilment: 'pickup', orderable: true });
    expect(res.body.orderable).toBe(false);

    res = await g.call('put', '/cart/address', { providerId: HOME.id, floor: '2', door: 'th' });
    expect(res.status).toBe(200);
    expect(res.body.address).toMatchObject({
      street: 'Vestergade',
      houseNo: '10',
      floor: '2',
      door: 'th',
    });
    const nearGroup = groupOf(res.body, near);
    expect(nearGroup).toMatchObject({ deliveryFeeOre: 2900, subtotalOre: 8000, totalOre: 10900 });
    expect(nearGroup.issues).toEqual([
      expect.objectContaining({ code: 'BELOW_MIN_ORDER', missingOre: 2000, blocking: true }),
    ]);
    expect(codes(groupOf(res.body, far))).toEqual(['OUTSIDE_DELIVERY_ZONE']);

    // Fixes: the far restaurant becomes pickup; one more cola reaches the minimum order.
    await g.call('put', `/cart/restaurants/${far.id}/prefs`, { fulfilment: 'pickup' });
    res = await g.call('post', '/cart/items', { itemId: near.cola.id });
    expect(res.body.groups.map((x: Group) => x.orderable)).toEqual([true, true, true]);
    expect(res.body).toMatchObject({
      orderable: true,
      subtotalOre: 8000 + 2500 + 2500 + 2500,
      deliveryFeeOre: 2900,
      totalOre: 8000 + 2500 + 2500 + 2500 + 2900,
    });
    // The pickup-only restaurant cannot be switched to delivery.
    const noDelivery = await g.call('put', `/cart/restaurants/${pickupOnly.id}/prefs`, {
      fulfilment: 'delivery',
    });
    expect(noDelivery.body.code).toBe('DELIVERY_UNAVAILABLE');
  });

  it('price change (shown once), deleted item kept and flagged, closed and paused restaurants', async () => {
    const s = await shop('Changes');
    const g = client();
    await g.call('post', '/cart/items', pizzaBody(s));
    let res = await g.call('post', '/cart/items', { itemId: s.cola.id });
    const [pizzaLine, colaLine] = groupOf(res.body, s).lines;

    await infra.deps.db
      .update(itemVariants)
      .set({ priceOre: 9000 })
      .where(eq(itemVariants.id, s.normal.id));
    res = await g.call('get', '/cart');
    const priceIssue = groupOf(res.body, s).issues.find((i) => i.code === 'PRICE_CHANGED');
    expect(priceIssue).toMatchObject({
      lineId: pizzaLine!.id,
      blocking: false,
      previousUnitPriceOre: 8000,
      unitPriceOre: 9000,
    });
    expect(groupOf(res.body, s).lines[0]!.unitPriceOre).toBe(9000);
    res = await g.call('get', '/cart');
    expect(codes(groupOf(res.body, s))).not.toContain('PRICE_CHANGED');

    await infra.deps.db
      .update(menuItems)
      .set({ deletedAt: new Date() })
      .where(eq(menuItems.id, s.cola.id));
    res = await g.call('get', '/cart');
    const group = groupOf(res.body, s);
    expect(group.lines.find((l) => l.id === colaLine!.id)).toMatchObject({
      available: false,
      unitPriceOre: null,
      lineTotalOre: 0,
    });
    expect(group.issues).toContainEqual(
      expect.objectContaining({
        code: 'ITEM_UNAVAILABLE',
        lineId: colaLine!.id,
        reason: 'REMOVED',
      }),
    );
    expect(group.subtotalOre).toBe(9000);
    expect(group.orderable).toBe(false);

    await infra.deps.db
      .update(restaurants)
      .set({ pausedUntil: new Date(Date.now() + 1800_000) })
      .where(eq(restaurants.id, s.id));
    expect(codes(groupOf((await g.call('get', '/cart')).body, s))).toContain('RESTAURANT_PAUSED');

    const closed = await shop('Closed', { hours: 'closed-today' });
    res = await g.call('post', '/cart/items', { itemId: closed.cola.id });
    const closedIssue = groupOf(res.body, closed).issues.find(
      (i) => i.code === 'RESTAURANT_CLOSED',
    );
    expect(closedIssue).toMatchObject({ nextOpenAt: expect.any(String) });
  });

  it('scheduled orders: bookable slots, invalid times refused, closed restaurant can be scheduled', async () => {
    const s = await shop('Lunch', { hours: 'lunch', pickup: true });
    const g = client();
    await g.call('post', '/cart/items', { itemId: s.cola.id });
    await g.call('put', '/cart/address', { providerId: HOME.id });
    const slots = await g.call('get', `/cart/restaurants/${s.id}/slots`, undefined, {
      fulfilment: 'pickup',
    });
    expect(slots.status).toBe(200);
    const items = slots.body.items as string[];
    expect(items.length).toBeGreaterThan(0);
    for (const iso of items) {
      const d = new Date(iso);
      expect(d.getTime() % (15 * 60_000)).toBe(0);
      const t = toCopenhagenParts(d).time;
      // Pickup prep 20 min after opening at 11:00 → first slot 11:30 (rounded to 5, then 15).
      expect(t >= '11:30' && t <= '14:00').toBe(true);
    }
    const ok = await g.call('put', `/cart/restaurants/${s.id}/prefs`, {
      fulfilment: 'pickup',
      scheduledFor: items.at(-1),
      note: 'Henter kl. 12',
    });
    expect(ok.status).toBe(200);
    const group = groupOf(ok.body, s);
    expect(group).toMatchObject({ fulfilment: 'pickup', scheduledFor: items.at(-1) });
    expect(codes(group)).not.toContain('RESTAURANT_CLOSED');
    expect(codes(group)).not.toContain('SLOT_UNAVAILABLE');

    // 03:00 tomorrow (Copenhagen) is outside the hours.
    const night = new Date(items.at(-1)!);
    night.setUTCHours(2, 0, 0, 0);
    expect(
      (
        await g.call('put', `/cart/restaurants/${s.id}/prefs`, {
          fulfilment: 'pickup',
          scheduledFor: night.toISOString(),
        })
      ).body.code,
    ).toBe('SLOT_UNAVAILABLE');
    const unaligned = new Date(new Date(items[0]!).getTime() + 7 * 60_000).toISOString();
    expect(
      (
        await g.call('put', `/cart/restaurants/${s.id}/prefs`, {
          fulfilment: 'pickup',
          scheduledFor: unaligned,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await g.call('get', `/cart/restaurants/${uuidv7()}/slots`, undefined, {
          fulfilment: 'pickup',
        })
      ).status,
    ).toBe(404);
  });
});

describe('cart · owners', () => {
  it('forgetting the address: delivery needs a new one, nothing else changes', async () => {
    const s = await shop('Forget');
    const g = client();
    // Nothing to forget: no cart is made for it.
    const none = await g.call('delete', '/cart/address');
    expect([none.status, none.body.address, none.body.groups]).toEqual([200, null, []]);
    await g.call('post', '/cart/items', pizzaBody(s));
    await g.call('put', '/cart/address', { providerId: HOME.id });
    const res = await g.call('delete', '/cart/address');
    expect(res.status).toBe(200);
    expect(res.body.address).toBeNull();
    expect(res.body.orderable).toBe(false);
    expect(codes(groupOf(res.body, s))).toEqual(['ADDRESS_REQUIRED']);
    expect(groupOf(res.body, s).lines).toHaveLength(1);
    expect(
      (await g.call('put', '/cart/address', { providerId: HOME.id })).body.address,
    ).toBeTruthy();
  });

  it('a customer uses a saved address; a guest cannot', async () => {
    const s = await shop('Saved');
    const c = await customer('saver');
    await infra.deps.db.insert(customers).values({ userId: c.user.id }).onConflictDoNothing();
    await infra.deps.db
      .insert(postcodes)
      .values({ code: HOME.postcode, name: HOME.city, municipalityCode: HOME.municipalityCode })
      .onConflictDoNothing();
    const [saved] = await infra.deps.db
      .insert(customerAddresses)
      .values({
        customerId: c.user.id,
        darId: HOME.id,
        street: HOME.street,
        houseNo: HOME.houseNo,
        postcode: HOME.postcode,
        city: HOME.city,
        location: HOME.location,
        floor: 'st',
        isDefault: true,
      })
      .returning();
    await c.call('post', '/cart/items', pizzaBody(s));
    const res = await c.call('put', '/cart/address', { addressId: saved!.id });
    expect(res.body.address).toMatchObject({ savedAddressId: saved!.id, floor: 'st' });
    expect(groupOf(res.body, s).deliveryFeeOre).toBe(2900);
    expect(c.jar.has('rdk_cart')).toBe(false); // customers need no cart cookie

    const g = client();
    await g.call('post', '/cart/items', pizzaBody(s));
    expect((await g.call('put', '/cart/address', { addressId: saved!.id })).status).toBe(401);
    const intruder = await customer('intruder');
    expect((await intruder.call('put', '/cart/address', { addressId: saved!.id })).status).toBe(
      404,
    );
  });

  it('carts are isolated: lines of another cart are not found; no cookie = empty cart', async () => {
    const s = await shop('Isolation');
    const a = await customer('a');
    const res = await a.call('post', '/cart/items', pizzaBody(s));
    const lineId = groupOf(res.body, s).lines[0]!.id;
    const b = await customer('b');
    expect((await b.call('patch', `/cart/items/${lineId}`, { qty: 9 })).status).toBe(404);
    expect((await b.call('delete', `/cart/items/${lineId}`)).status).toBe(404);
    const g = client();
    expect((await g.call('delete', `/cart/items/${lineId}`)).status).toBe(404);
    expect((await g.call('get', '/cart')).body.groups).toEqual([]);
    // A forged guest cookie is just an unknown cart.
    g.jar.set('rdk_cart', 'forged-token');
    expect((await g.call('get', '/cart')).body.groups).toEqual([]);
    expect(groupOf((await a.call('get', '/cart')).body, s).lines[0]!.qty).toBe(1);
  });

  it('guest cart changes need the CSRF header', async () => {
    const s = await shop('Csrf');
    const g = client();
    await g.call('post', '/cart/items', { itemId: s.cola.id });
    const forged = await request(app)
      .post('/api/v1/cart/items')
      .set('Cookie', `rdk_cart=${g.jar.get('rdk_cart')}`)
      .send({ itemId: s.cola.id });
    expect(forged.status).toBe(403);
    expect(forged.body.code).toBe('CSRF_INVALID');
  });

  it('merge after sign-in: guest lines join the customer cart within limits; the guest cart is gone', async () => {
    const [r1, r2, r3, r4] = [
      await shop('M1'),
      await shop('M2'),
      await shop('M3'),
      await shop('M4'),
    ];
    const c = await customer('merger');
    await c.call('post', '/cart/items', { itemId: r2.cola.id });
    await c.call('post', '/cart/items', pizzaBody(r1)); // also in the guest cart below

    const g = client();
    await g.call('post', '/cart/items', pizzaBody(r1, { qty: 2 }));
    await g.call('post', '/cart/items', { itemId: r1.cola.id });
    await g.call('post', '/cart/items', { itemId: r3.cola.id });
    await g.call('put', `/cart/restaurants/${r3.id}/prefs`, { fulfilment: 'pickup' });
    await g.call('post', '/cart/items', { itemId: r4.cola.id }); // a 4th restaurant
    await g.call('put', `/cart/restaurants/${r1.id}/prefs`, { fulfilment: 'pickup' });
    await g.call('put', '/cart/address', { providerId: HOME.id });

    // Signed in now: same browser (cookies), plus the session.
    const signedIn = client(
      `Bearer ${await tokens.signAccess({ userId: c.user.id, sessionId: uuidv7(), mfa: false })}`,
    );
    for (const [k, v] of g.jar) signedIn.jar.set(k, v);
    const res = await signedIn.call('post', '/cart/merge');
    expect(res.status).toBe(200);
    expect(res.body.merge).toEqual({
      moved: 3,
      skipped: [{ itemId: r4.cola.id, qty: 1, code: 'CART_RESTAURANT_LIMIT' }],
    });
    const g1 = groupOf(res.body, r1);
    expect(g1.lines.map((l) => l.qty).sort()).toEqual([1, 3]); // pizza 1 + 2, cola 1
    expect(g1.fulfilment).toBe('delivery'); // the customer's own choice for r1 stays
    expect(groupOf(res.body, r3).fulfilment).toBe('pickup'); // guest started this group
    expect(res.body.groups).toHaveLength(3);
    expect(res.body.address).toMatchObject({ street: 'Vestergade' }); // taken from the guest cart
    expect(signedIn.jar.has('rdk_cart')).toBe(false);
    // The guest cart is deleted: the skipped line is nowhere any more.
    const leftovers = await infra.deps.db
      .select()
      .from(cartItems)
      .where(eq(cartItems.itemId, r4.cola.id));
    expect(leftovers).toHaveLength(0);
    // Merging again without a guest cart changes nothing.
    expect((await c.call('post', '/cart/merge')).body.merge).toEqual({ moved: 0, skipped: [] });
  });

  it('expired carts are not served and are cleaned up', async () => {
    const s = await shop('Expiry');
    const g = client();
    await g.call('post', '/cart/items', { itemId: s.cola.id });
    await infra.deps.db
      .update(carts)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(sql`${carts.id} in (select cart_id from cart_items where item_id = ${s.cola.id})`);
    expect((await g.call('get', '/cart')).body.groups).toEqual([]);
    expect(await cleanupExpiredCarts(infra.deps.db)).toBeGreaterThanOrEqual(1);
    const left = await infra.deps.db
      .select()
      .from(cartItems)
      .where(eq(cartItems.itemId, s.cola.id));
    expect(left).toHaveLength(0);
    // A new change starts a fresh cart.
    const res = await g.call('post', '/cart/items', { itemId: s.cola.id });
    expect(groupOf(res.body, s).lines[0]!.qty).toBe(1);
  });
});

it('retains a native guest cart by header without issuing a browser cart cookie', async () => {
  const s = await shop('Native');
  const r = await request(app)
    .post('/api/v1/cart/items')
    .set('X-RDK-Client', 'native')
    .send(pizzaBody(s))
    .expect(201);
  const token = r.headers['x-cart-token']!;
  expect(token).toBeTruthy();
  expect(String(r.headers['set-cookie'])).not.toContain('rdk_cart');
  const restored = await request(app)
    .get('/api/v1/cart')
    .set('X-RDK-Client', 'native')
    .set('X-Cart-Token', token)
    .expect(200);
  expect(groupOf(restored.body, s).lines).toHaveLength(1);
  await request(app)
    .get('/api/v1/cart')
    .set('Cookie', 'rdk_cart=' + token)
    .set('X-RDK-Client', 'native')
    .expect(403);
});

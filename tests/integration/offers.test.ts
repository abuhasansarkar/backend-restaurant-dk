import { and, asc, desc, eq, gt, inArray, sql } from 'drizzle-orm';
import type { Express } from 'express';
import request from 'supertest';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleNotificationEvent } from '../../src/jobs/handlers/notification-events.handler.js';
import { auditLogs } from '../../src/models/audit.js';
import { itemVariants, menuItems, modifierGroups, modifierOptions } from '../../src/models/menu.js';
import { menuItemModifierGroups } from '../../src/models/menu.js';
import { menuPriceHistory, offers } from '../../src/models/offers.js';
import { orderItems, restaurantOrders } from '../../src/models/orders.js';
import { outbox } from '../../src/models/platform.js';
import { users } from '../../src/models/users.js';
import { createAccessService } from '../../src/services/access.service.js';
import {
  createMembershipService,
  type MembershipService,
} from '../../src/services/membership.service.js';
import { createNotifier } from '../../src/services/notification.service.js';
import { createTokenService } from '../../src/services/token.service.js';
import { addDays, copenhagenToUtc, parseHm, toCopenhagenParts } from '../../src/utils/time.js';
import { createOrderFixtures, type Client, type Shop } from '../helpers/order-fixtures.js';
import { startTestInfra, testConfig, type TestInfra } from '../helpers/test-app.js';

/*
 * F42 timed offers, end to end over HTTP. Only the clock is faked: "today" is 40 days ahead, so the
 * prices of the last 30 days are on record (the database writes them with its own, real clock).
 */

let infra: TestInfra;
let app: Express;
let memberships: MembershipService;
const tokens = createTokenService(testConfig().auth.accessTokenSecret);

const DAY0 = addDays(toCopenhagenParts(new Date()).date, 40);
const day = (n: number) => addDays(DAY0, n);
/** Sets the clock to Copenhagen "HH:mm" (or "HH:mm:ss") on DAY0 + n. */
const clock = (time: string, n = 0) => {
  const [h, m, s] = time.split(':') as [string, string, string?];
  const at = copenhagenToUtc(day(n), parseHm(`${h}:${m}`)).getTime() + Number(s ?? 0) * 1000;
  vi.setSystemTime(at);
  return new Date(at);
};

beforeAll(async () => {
  infra = await startTestInfra();
  app = infra.makeApp();
  memberships = createMembershipService({
    db: infra.deps.db,
    access: createAccessService({ db: infra.deps.db, redis: infra.deps.redis }),
  });
  vi.useFakeTimers({ toFake: ['Date'] });
});

beforeEach(() => {
  clock('12:00');
});

afterAll(async () => {
  vi.useRealTimers();
  await infra?.stop();
});

const fx = createOrderFixtures(() => ({ infra, app, memberships }), tokens);
type Role = 'owner' | 'manager' | 'cashier' | 'kitchen' | 'driver';

// ---------- helpers ----------

/** Sessions last minutes and these tests jump hours: every call signs in afresh. */
const staff = async (
  s: Shop,
  method: 'get' | 'post' | 'patch' | 'delete',
  path: string,
  body?: object,
  role: Role = 'owner',
) => {
  const agent = request(app);
  const url = `/api/v1/merchant/restaurants/${s.id}${path}`;
  const r = agent[method](url).set('Authorization', await fx.bearerFor(s.staff[role].id));
  return body ? r.send(body) : r;
};

const twenty = (s: Shop, o: Record<string, unknown> = {}) => ({
  nameDa: 'Happy hour',
  kind: 'percent',
  percent: 20,
  items: [{ itemId: s.dish.id }],
  startsOn: day(0),
  endsOn: day(6),
  ...o,
});

interface OfferBody {
  id: string;
  version: number;
  status: string;
  stats: { orders: number; qty: number; salesOre: number; discountOre: number };
  lines: { itemId: string; variantId: string | null; offerPriceOre: number | null }[];
}
async function makeOffer(s: Shop, o: Record<string, unknown> = {}) {
  const res = await staff(s, 'post', '/offers', twenty(s, o));
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as OfferBody;
}

/** Another dish in the same category. */
async function dish(s: Shop, basePriceOre: number, extra: Record<string, unknown> = {}) {
  const [row] = await infra.deps.db
    .insert(menuItems)
    .values({
      restaurantId: s.id,
      categoryId: s.dish.categoryId,
      nameDa: `Ret ${basePriceOre}`,
      basePriceOre,
      allergensDeclaredAt: new Date(),
      ...extra,
    })
    .returning();
  return row!;
}
async function sizes(s: Shop, itemId: string, prices: [string, number][]) {
  return infra.deps.db
    .insert(itemVariants)
    .values(
      prices.map(([nameDa, priceOre], i) => ({
        restaurantId: s.id,
        itemId,
        nameDa,
        priceOre,
        isDefault: i === 0,
        sort: i,
      })),
    )
    .returning();
}

interface MenuItem {
  id: string;
  priceOre: number;
  beforePriceOre?: number;
  offer?: { nameDa: string; endsAt: string };
  upcomingOffer?: { startsAt: string; endsAt: string; priceOre: number };
  variants: { id: string; priceOre: number; beforePriceOre?: number }[];
}
async function menuOf(s: Shop, query: Record<string, string> = {}) {
  const res = await request(app).get(`/api/v1/restaurants/${s.slug}/menu`).query(query);
  expect(res.status).toBe(200);
  const items = (res.body.categories as { items: MenuItem[] }[]).flatMap((c) => c.items);
  return { res, items, item: (id: string) => items.find((i) => i.id === id)! };
}

/** The same customer with a fresh session. */
const again = async (c: { user: { id: string } }): Promise<Client> =>
  fx.client({ bearer: await fx.bearerFor(c.user.id) });

const add = async (c: Client, itemId: string, extra: object = {}) => {
  await c.call('get', '/cart');
  const res = await c.call('post', '/cart/items', { itemId, ...extra });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res;
};
const group = (s: Shop, extra: object = {}) => ({
  restaurantId: s.id,
  fulfilment: 'pickup',
  paymentMethod: 'pay_at_pickup',
  ...extra,
});
const place = (c: Client, groups: object[]) =>
  c.call('post', '/checkouts', { groups }, { 'Idempotency-Key': `offer-${uuidv7()}` });
const quote = async (c: Client, groups: object[]) => {
  // A quote does not ask how it will be paid.
  const res = await c.call('post', '/checkouts/quote', {
    groups: groups.map((g) => ({ ...g, paymentMethod: undefined, expectedTotalOre: undefined })),
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.groups[0];
};
const linesOf = (orderId: string) =>
  infra.deps.db
    .select()
    .from(orderItems)
    .where(eq(orderItems.restaurantOrderId, orderId))
    .orderBy(asc(orderItems.sort));
const vatAddsUp = (o: { vatBreakdown: { grossOre: number }[]; totalOre: number }) =>
  expect(o.vatBreakdown.reduce((n, v) => n + v.grossOre, 0)).toBe(o.totalOre);

// ---------- the menu ----------

describe('offers · the public menu', () => {
  it('changes the price at the minute, without a job and without clearing the cache', async () => {
    const s = await fx.shop();
    await makeOffer(s, { windows: [{ from: '14:00', until: '17:00' }] });
    const price = async (time: string, n = 0) => {
      clock(time, n);
      const { priceOre, beforePriceOre } = (await menuOf(s)).item(s.dish.id);
      return [priceOre, beforePriceOre];
    };
    expect(await price('13:59')).toEqual([10000, undefined]);
    expect(await price('14:00')).toEqual([8000, 10000]);
    expect(await price('16:59')).toEqual([8000, 10000]);
    expect(await price('17:00')).toEqual([10000, undefined]);
    expect(await price('15:00', 6)).toEqual([8000, 10000]);
    expect(await price('17:00', 6)).toEqual([10000, undefined]);
    expect(await price('15:00', 7)).toEqual([10000, undefined]);
  });

  it('says what ends when, what starts later today, and when to fetch again', async () => {
    const s = await fx.shop();
    await makeOffer(s, { nameEn: 'Happy hour EN', windows: [{ from: '14:00', until: '17:00' }] });
    const start = copenhagenToUtc(day(0), 14 * 60).toISOString();
    const end = copenhagenToUtc(day(0), 17 * 60).toISOString();

    let m = await menuOf(s);
    expect(m.item(s.dish.id).offer).toBeUndefined();
    expect(m.item(s.dish.id).upcomingOffer).toMatchObject({
      nameDa: 'Happy hour',
      nameEn: 'Happy hour EN',
      startsAt: start,
      endsAt: end,
      priceOre: 8000,
    });
    expect(m.res.body.nextPriceChangeAt).toBe(start);
    expect(m.res.headers['cache-control']).toBe('public, max-age=15');

    clock('16:59:50');
    m = await menuOf(s);
    expect(m.item(s.dish.id).offer).toMatchObject({ nameDa: 'Happy hour', endsAt: end });
    expect(m.item(s.dish.id).upcomingOffer).toBeUndefined();
    expect(m.res.body.nextPriceChangeAt).toBe(end);
    // A cache may not keep the offer price past 17:00.
    expect(m.res.headers['cache-control']).toBe('public, max-age=10');
  });

  it('leaves a menu without offers exactly as it was', async () => {
    const s = await fx.shop();
    const { res, items } = await menuOf(s);
    expect(Object.keys(res.body)).toEqual(['categories']);
    for (const key of ['offer', 'upcomingOffer', 'beforePriceOre']) {
      expect(items[0]).not.toHaveProperty(key);
    }
  });

  it('prices sizes, price filters and other items on their own', async () => {
    const s = await fx.shop();
    const pizza = await dish(s, 9000);
    const [small, large] = await sizes(s, pizza.id, [
      ['Lille', 9000],
      ['Stor', 14000],
    ]);
    await makeOffer(s, {
      kind: 'price',
      percent: undefined,
      items: [{ itemId: pizza.id, variantId: large!.id, priceOre: 9900 }],
    });
    const m = await menuOf(s);
    // The default size keeps its price; the large one is on offer.
    expect(m.item(pizza.id)).toMatchObject({ priceOre: 9000, offer: { nameDa: 'Happy hour' } });
    expect(m.item(pizza.id).beforePriceOre).toBeUndefined();
    expect(m.item(pizza.id).variants.map((v) => [v.id, v.priceOre, v.beforePriceOre])).toEqual([
      [small!.id, 9000, undefined],
      [large!.id, 9900, 14000],
    ]);
    expect(m.item(s.dish.id)).toMatchObject({ priceOre: 10000 });
    expect(m.item(s.dish.id).offer).toBeUndefined();

    await makeOffer(s, { percent: 50 });
    const cheap = await menuOf(s, { maxPriceOre: '6000' });
    expect(cheap.items.map((i) => i.id)).toEqual([s.dish.id]);
  });

  it('shows the badge in the list, and the offer price in search and its price filter', async () => {
    const s = await fx.shop(`Tilbudshus ${uuidv7().slice(-6)}`);
    const { lat, lng } = fx.HOME.location;
    const search = async (extra: object = {}) => {
      const res = await request(app)
        .get('/api/v1/search')
        .query({ lat, lng, q: 'Ret', ...extra });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return (
        res.body.items as { restaurant: { id: string; badges: string[] }; dishes: object[] }[]
      ).find((i) => i.restaurant.id === s.id);
    };
    expect(await search()).toMatchObject({
      restaurant: { badges: [] },
      dishes: [{ fromPriceOre: 10000, onOffer: false }],
    });
    expect((await search({ maxPriceOre: 8500 }))?.dishes ?? []).toEqual([]);
    await makeOffer(s, { windows: [{ from: '11:00', until: '13:00' }] });
    expect(await search()).toMatchObject({
      restaurant: { badges: ['offer'] },
      dishes: [{ fromPriceOre: 8000, onOffer: true }],
    });
    expect((await search({ maxPriceOre: 8500 }))?.dishes).toHaveLength(1);
    const list = await request(app).get('/api/v1/restaurants').query({ lat, lng });
    const card = (list.body.items as { id: string; badges: string[] }[]).find((r) => r.id === s.id);
    expect(card?.badges).toEqual(['offer']);
    clock('13:00');
    expect(await search()).toMatchObject({
      restaurant: { badges: [] },
      dishes: [{ fromPriceOre: 10000, onOffer: false }],
    });
  });
});

// ---------- cart and checkout ----------

describe('offers · cart and checkout', () => {
  it('16:58 in the cart, 17:01 at checkout: nothing is ordered without a new yes', async () => {
    const s = await fx.shop();
    await makeOffer(s, { windows: [{ from: '14:00', until: '17:00' }] });
    const user = await fx.customer();
    clock('16:58');
    let c = await again(user);
    const added = await add(c, s.dish.id, { qty: 2 });
    expect(added.body.groups[0].lines[0]).toMatchObject({
      unitPriceOre: 8000,
      lineTotalOre: 16000,
      offer: {
        nameDa: 'Happy hour',
        beforeUnitPriceOre: 10000,
        endsAt: copenhagenToUtc(day(0), 17 * 60).toISOString(),
      },
    });
    const seen = await quote(c, [group(s)]);
    expect(seen).toMatchObject({ itemsSubtotalOre: 16000, discountOre: 0, totalOre: 16000 });
    vatAddsUp(seen);

    clock('17:01');
    c = await again(user);
    const refused = await place(c, [group(s, { expectedTotalOre: seen.totalOre })]);
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      code: 'PRICE_CHANGED',
      groups: [{ expectedTotalOre: 16000, totalOre: 20000 }],
    });
    const cart = await c.call('get', '/cart');
    expect(cart.body.groups[0].issues).toContainEqual(
      expect.objectContaining({
        code: 'PRICE_CHANGED',
        blocking: false,
        reason: 'OFFER_ENDED',
        offer: { nameDa: 'Happy hour', nameEn: null },
        previousUnitPriceOre: 8000,
        unitPriceOre: 10000,
      }),
    );
    expect(cart.body.groups[0].lines[0].offer).toBeNull();

    const ok = await place(c, [group(s, { expectedTotalOre: 20000 })]);
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect((await linesOf(ok.body.orders[0].id))[0]).toMatchObject({
      unitPriceOre: 10000,
      normalUnitPriceOre: null,
      offer: null,
      couponEligible: true,
    });
  });

  it('a scheduled order gets the price of the time it is for', async () => {
    const s = await fx.shop();
    await makeOffer(s, { windows: [{ from: '14:00', until: '17:00' }] });
    const user = await fx.customer();
    clock('12:00');
    let c = await again(user);
    await add(c, s.dish.id);
    const at = (time: string) => copenhagenToUtc(day(0), parseHm(time)).toISOString();
    const total = async (scheduledFor?: string) =>
      (await quote(c, [group(s, scheduledFor ? { scheduledFor } : {})])).totalOre;
    expect(await total()).toBe(10000);
    expect(await total(at('15:00'))).toBe(8000);
    expect(await total(at('17:00'))).toBe(10000);
    // …and the other way round: ordered during the hours, for after them.
    clock('15:00');
    c = await again(user);
    expect(await total()).toBe(8000);
    expect(await total(at('19:00'))).toBe(10000);

    // Adding to a cart that is already for 19:00 remembers that price: no false notice.
    await c.call('put', `/cart/restaurants/${s.id}/prefs`, {
      fulfilment: 'pickup',
      scheduledFor: at('19:00'),
    });
    await c.call('get', '/cart');
    const added = await add(c, s.dish.id, { note: 'uden løg' });
    expect(added.body.groups[0].issues).toEqual([]);

    const placed = await place(c, [group(s, { scheduledFor: at('19:00') })]);
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    expect(placed.body.orders[0].totalOre).toBe(20000);
  });

  it('extras keep their price; the order remembers the offer whatever happens to it later', async () => {
    const s = await fx.shop();
    const [g] = await infra.deps.db
      .insert(modifierGroups)
      .values({ restaurantId: s.id, nameDa: 'Ekstra', minSelect: 0, maxSelect: 1 })
      .returning();
    const [cheese] = await infra.deps.db
      .insert(modifierOptions)
      .values({ restaurantId: s.id, groupId: g!.id, nameDa: 'Ost', priceDeltaOre: 1000 })
      .returning();
    await infra.deps.db
      .insert(menuItemModifierGroups)
      .values({ restaurantId: s.id, itemId: s.dish.id, groupId: g!.id });
    const o = await makeOffer(s, { nameEn: 'Lunch deal' });
    const c = await fx.customer();
    await add(c, s.dish.id, { qty: 2, optionIds: [cheese!.id] });
    const placed = await place(c, [group(s, { expectedTotalOre: 18000 })]);
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    const order = placed.body.orders[0];
    expect(order).toMatchObject({ itemsSubtotalOre: 18000, discountOre: 0, totalOre: 18000 });
    vatAddsUp(order);
    expect(order.items[0]).toMatchObject({
      unitPriceOre: 9000,
      lineTotalOre: 18000,
      offer: { nameDa: 'Happy hour', nameEn: 'Lunch deal', beforeUnitPriceOre: 11000 },
    });
    const [line] = await linesOf(order.id);
    expect(line).toMatchObject({
      normalUnitPriceOre: 11000,
      vatOre: 3600, // 25 % included in 180 kr
      offer: { offerId: o.id, kind: 'percent', percent: 20, beforeUnitPriceOre: 11000 },
      couponEligible: false,
    });

    expect((await staff(s, 'get', `/offers/${o.id}`)).body.stats).toEqual({
      orders: 1,
      qty: 2,
      salesOre: 18000,
      discountOre: 4000,
    });
    expect((await staff(s, 'delete', `/offers/${o.id}`)).status).toBe(204);
    const mine = await c.call('get', `/checkouts/${placed.body.id}`);
    expect(mine.status, JSON.stringify(mine.body)).toBe(200);
    expect(mine.body.orders[0]).toMatchObject({
      totalOre: 18000,
      items: [{ unitPriceOre: 9000, offer: { nameDa: 'Happy hour' } }],
    });
    expect((await menuOf(s)).item(s.dish.id).priceOre).toBe(10000);
  });

  it('the receipt mail says what a dish cost before; without a before price only what was paid', async () => {
    const s = await fx.shop();
    const other = await dish(s, 5000);
    await makeOffer(s, { items: [{ itemId: s.dish.id }, { itemId: other.id }] });
    // ⚖️ A price from yesterday is no before price for the last 30 days.
    await infra.deps.db
      .update(menuPriceHistory)
      .set({ validFrom: new Date(Date.now() - 86_400_000) })
      .where(eq(menuPriceHistory.itemId, other.id));
    const receiptFor = async (locale: 'da' | 'en') => {
      const c = await fx.customer();
      const [seen] = await infra.deps.db
        .select({ id: outbox.id })
        .from(outbox)
        .orderBy(desc(outbox.id))
        .limit(1);
      await infra.deps.db
        .update(users)
        .set({ emailVerifiedAt: new Date(), locale })
        .where(eq(users.id, c.user.id));
      await add(c, s.dish.id, { qty: 2 });
      await add(c, other.id);
      const placed = await place(c, [group(s, { fulfilment: 'pickup' })]);
      expect(placed.status, JSON.stringify(placed.body)).toBe(201);
      const order = placed.body.orders[0] as { id: string; totalOre: number };
      expect(order.totalOre).toBe(20000);
      const accepted = await s.api('post', `/${order.id}/accept`, 'kitchen', {
        prepMinutes: 10,
        version: 1,
      });
      expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
      await fx.markReady(s, order.id);
      const paid = await s.api('post', `/${order.id}/mark-paid`, 'cashier', {
        method: 'cash',
        amountOre: 20000,
      });
      expect(paid.status, JSON.stringify(paid.body)).toBe(200);
      const events = await infra.deps.db
        .select()
        .from(outbox)
        .where(gt(outbox.id, seen?.id ?? 0))
        .orderBy(asc(outbox.id));
      const notifier = createNotifier({
        db: infra.deps.db,
        mailer: infra.deps.mailer,
        sms: { name: 'none', send: async () => undefined },
        push: infra.deps.push,
        realtime: null,
        legalFooter: ['Restaurant DK ApS'],
      });
      for (const e of events) {
        await handleNotificationEvent(
          {
            outboxId: e.id,
            aggregate: e.aggregate,
            aggregateId: e.aggregateId,
            eventType: e.eventType,
            payload: e.payload,
            // The database stamped the event with its own clock, 40 days back: too old to mail about.
            occurredAt: new Date().toISOString(),
          },
          { db: infra.deps.db, notifier, appPublicUrl: 'https://app.test' },
        );
      }
      const mail = infra.deps.mailer.sent.filter((m) => m.to === c.user.email).at(-1);
      return mail!.text;
    };
    const danish = await receiptFor('da');
    expect(danish).toContain('2 × Ret – 160,00');
    expect(danish).toContain('(tilbud, før 200,00');
    expect(danish).toContain('1 × Ret 5000 – 40,00');
    expect(danish.match(/før/g)).toHaveLength(1);
    expect(await receiptFor('en')).toContain('(offer, before 200');
  });

  it('the minimum order counts what the food costs on offer', async () => {
    const s = await fx.shop(); // minimum 50 kr
    await makeOffer(s, { percent: 60 });
    const c = await fx.customer();
    await add(c, s.dish.id);
    await c.call('put', '/cart/address', { providerId: fx.HOME.id });
    const q = await quote(c, [group(s, { fulfilment: 'delivery' })]);
    expect(q.issues).toEqual([
      expect.objectContaining({ code: 'BELOW_MIN_ORDER', missingOre: 1000 }),
    ]);
    expect(q.deliveryFeeOre).toBe(2900); // never discounted
  });

  it('pausing brings the normal price back at once, resuming the offer price', async () => {
    const s = await fx.shop();
    const o = await makeOffer(s);
    const price = async () => (await menuOf(s)).item(s.dish.id).priceOre;
    expect(await price()).toBe(8000);
    clock('12:10');
    expect((await staff(s, 'post', `/offers/${o.id}/pause`)).body.status).toBe('paused');
    expect(await price()).toBe(10000);
    const c = await fx.customer();
    expect((await add(c, s.dish.id)).body.groups[0].lines[0].unitPriceOre).toBe(10000);
    clock('12:20');
    expect((await staff(s, 'post', `/offers/${o.id}/resume`)).body.status).toBe('running');
    expect(await price()).toBe(8000);
  });
});

// ---------- coupons ----------

describe('offers · with coupons', () => {
  const coupon = async (s: Shop, body: object = {}) => {
    const code = `K-${uuidv7().slice(-8).toUpperCase()}`;
    const res = await staff(s, 'post', '/coupons', { code, type: 'percent', percent: 10, ...body });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return code;
  };

  it('a coupon counts only what is not on offer, in the total and in the VAT', async () => {
    const s = await fx.shop();
    const beer = await dish(s, 5000, { vatRateBp: 0 }); // another VAT rate, to see the split
    await makeOffer(s);
    const code = await coupon(s);
    const c = await fx.customer();
    await add(c, s.dish.id); // 80 kr on offer
    await add(c, beer.id); // 50 kr, normal
    const q = await quote(c, [group(s, { couponCode: code })]);
    expect(q).toMatchObject({
      itemsSubtotalOre: 13000,
      discountOre: 500,
      totalOre: 12500,
      coupon: { code, discountOre: 500, offersExcluded: true },
    });
    vatAddsUp(q);
    expect(q.vatBreakdown).toEqual([
      expect.objectContaining({ rateBp: 2500, grossOre: 8000 }),
      expect.objectContaining({ rateBp: 0, grossOre: 4500 }),
    ]);
    const placed = await place(c, [group(s, { couponCode: code, expectedTotalOre: 12500 })]);
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    vatAddsUp(placed.body.orders[0]);
  });

  it('only items on offer, or too little else: refused with its own reason', async () => {
    const s = await fx.shop();
    const cola = await dish(s, 2500);
    await makeOffer(s);
    const any = await coupon(s);
    const min = await coupon(s, { minSubtotalOre: 10000 });
    const high = await coupon(s, { minSubtotalOre: 50000 });
    const c = await fx.customer();
    await add(c, s.dish.id);
    const error = async (code: string) =>
      (await quote(c, [group(s, { couponCode: code })])).couponError;
    expect(await error(any)).toMatchObject({ code: 'COUPON_NOT_FOR_OFFERS' });
    await add(c, cola.id); // 80 + 25: enough food for the minimum, but not without the offer
    expect(await error(any)).toBeNull();
    expect(await error(min)).toMatchObject({
      code: 'COUPON_NOT_FOR_OFFERS',
      minSubtotalOre: 10000,
    });
    expect(await error(high)).toMatchObject({ code: 'COUPON_MIN_ORDER_NOT_MET' });
    const refused = await place(c, [group(s, { couponCode: min })]);
    expect(refused.status).toBe(422);
    expect(refused.body.code).toBe('COUPON_NOT_FOR_OFFERS');
  });

  it('an offer can allow coupons', async () => {
    const s = await fx.shop();
    await makeOffer(s, { combineWithCoupons: true });
    const code = await coupon(s);
    const c = await fx.customer();
    await add(c, s.dish.id);
    expect(await quote(c, [group(s, { couponCode: code })])).toMatchObject({
      itemsSubtotalOre: 8000,
      discountOre: 800,
      totalOre: 7200,
      coupon: { offersExcluded: false },
    });
  });
});

// ---------- the restaurant changes an order (F34) ----------

describe('offers · changed orders', () => {
  it('fewer of a dish, and a replacement at the price it had when ordered', async () => {
    const s = await fx.shop();
    const beer = await dish(s, 5000);
    const soup = await dish(s, 9000);
    await makeOffer(s, {
      items: [{ itemId: s.dish.id }, { itemId: soup.id }],
      windows: [{ from: '11:00', until: '13:00' }],
    });
    const code = `K-${uuidv7().slice(-8).toUpperCase()}`;
    await staff(s, 'post', '/coupons', { code, type: 'percent', percent: 10 });
    const user = await fx.customer();
    await add(user, s.dish.id, { qty: 2 }); // 2 × 80 on offer
    await add(user, beer.id, { qty: 2 }); // 2 × 50, coupon −10
    const placed = await place(user, [group(s, { couponCode: code, expectedTotalOre: 25000 })]);
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    const id = placed.body.orders[0].id as string;
    const [pizza, drink] = await linesOf(id);

    clock('13:30'); // the offer is over for today; the order keeps its time
    const row = async () =>
      (await infra.deps.db.select().from(restaurantOrders).where(eq(restaurantOrders.id, id)))[0]!;
    const res = await staff(s, 'post', `/orders/${id}/changes`, {
      version: (await row()).version,
      customerAgreed: true,
      items: [
        { orderItemId: pizza!.id, replacement: { itemId: soup.id } },
        { orderItemId: drink!.id, qty: 1 },
      ],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const [after, drinkAfter] = await linesOf(id);
    // Soup was 72 on offer at 12:00 (90 normally); coupons still do not count the line.
    expect(after).toMatchObject({
      unitPriceOre: 7200,
      normalUnitPriceOre: 9000,
      lineTotalOre: 14400,
      couponEligible: false,
      offer: { nameDa: 'Happy hour' },
    });
    expect(drinkAfter).toMatchObject({ qty: 1, couponEligible: true, offer: null });
    const order = await row();
    expect(order).toMatchObject({ itemsSubtotalOre: 19400, discountOre: 500, totalOre: 18900 });
    vatAddsUp(order);
  });
});

// ---------- before prices ----------

describe('offers · price history and before prices (⚖️)', () => {
  const history = (itemId: string) =>
    infra.deps.db
      .select()
      .from(menuPriceHistory)
      .where(eq(menuPriceHistory.itemId, itemId))
      .orderBy(asc(menuPriceHistory.validFrom));

  it('the database records every price, whoever changes it', async () => {
    const s = await fx.shop();
    const made = await staff(s, 'post', '/menu/items', {
      categoryId: s.dish.categoryId,
      nameDa: 'Pasta',
      basePriceOre: 8900,
      variants: [
        { nameDa: 'Lille', priceOre: 8900, isDefault: true },
        { nameDa: 'Stor', priceOre: 11900 },
      ],
    });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const id = made.body.id as string;
    const large = (made.body.variants as { id: string; nameDa: string }[])[1]!;
    const patch = await staff(s, 'patch', `/menu/items/${id}/variants/${large.id}`, {
      priceOre: 12900,
    });
    expect(patch.status, JSON.stringify(patch.body)).toBe(200);
    await staff(s, 'patch', `/menu/items/${id}/variants/${large.id}`, { nameDa: 'Kæmpe' });
    await infra.deps.db.execute(
      sql`update menu_items set base_price_ore = 7900, name_da = 'Pasta 2' where id = ${id}`,
    );
    const rows = await history(id);
    const of = (variantId: string | null) =>
      rows.filter((r) => r.variantId === variantId).map((r) => [r.priceOre, r.validUntil === null]);
    expect(of(null)).toEqual([
      [8900, false],
      [7900, true],
    ]);
    expect(of(large.id)).toEqual([
      [11900, false],
      [12900, true],
    ]);
    // No gap: a price ends when the next one begins.
    const big = rows.filter((r) => r.variantId === large.id);
    expect(big[0]!.validUntil).toEqual(big[1]!.validFrom);
    expect(rows.every((r) => r.restaurantId === s.id)).toBe(true);
  });

  it('a second offer within 30 days shows no before price; the discount still counts', async () => {
    const s = await fx.shop();
    await makeOffer(s, { endsOn: day(1) });
    expect((await menuOf(s)).item(s.dish.id)).toMatchObject({
      priceOre: 8000,
      beforePriceOre: 10000,
    });
    clock('12:00', 5);
    await makeOffer(s, { startsOn: day(5), endsOn: day(6) });
    const second = (await menuOf(s)).item(s.dish.id);
    expect(second).toMatchObject({ priceOre: 8000, offer: { nameDa: 'Happy hour' } });
    expect(second.beforePriceOre).toBeUndefined();
    const c = await fx.customer();
    expect((await add(c, s.dish.id)).body.groups[0].lines[0].offer).toMatchObject({
      beforeUnitPriceOre: null,
    });
    // 31 days after the first offer it is a real reduction again.
    clock('12:00', 33);
    await makeOffer(s, { startsOn: day(33), endsOn: day(34), nameDa: 'Senere' });
    // (the second offer ended on day 6, 27 days before: still counts)
    expect((await menuOf(s)).item(s.dish.id).beforePriceOre).toBeUndefined();
    clock('12:00', 40);
    await makeOffer(s, { startsOn: day(40), endsOn: day(41), percent: 40 });
    expect((await menuOf(s)).item(s.dish.id)).toMatchObject({
      priceOre: 6000,
      beforePriceOre: 8000,
    });
  });
});

// ---------- managing ----------

describe('offers · the restaurant', () => {
  it('create, list, change, pause, resume, delete; audited, with menu events', async () => {
    const s = await fx.shop();
    const made = await staff(s, 'post', '/offers', {
      ...twenty(s),
      windows: [
        { from: '18:00', until: '22:00' },
        { from: '14:00', until: '17:00' },
      ],
      weekdays: [7, 6, 5, 4, 3, 2, 1, 1],
      startsOn: day(1),
      endsOn: day(7),
    });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(made.body).toMatchObject({
      nameDa: 'Happy hour',
      nameEn: null,
      kind: 'percent',
      percent: 20,
      amountOre: null,
      startsOn: day(1),
      endsOn: day(7),
      weekdays: null, // every day
      windows: [
        { from: '14:00', until: '17:00' },
        { from: '18:00', until: '22:00' },
      ],
      combineWithCoupons: false,
      status: 'scheduled',
      period: { startsAt: copenhagenToUtc(day(1), 14 * 60).toISOString() },
      lines: [{ itemId: s.dish.id, normalPriceOre: 10000, offerPriceOre: 8000 }],
      stats: { orders: 0, qty: 0, salesOre: 0, discountOre: 0 },
      version: 1,
    });
    const id = made.body.id as string;
    const list = await staff(s, 'get', '/offers', undefined, 'manager');
    expect((list.body.items as OfferBody[]).map((o) => o.id)).toEqual([id]);

    const stale = await staff(s, 'patch', `/offers/${id}`, { version: 9, percent: 30 });
    expect([stale.status, stale.body.code]).toEqual([409, 'VERSION_CONFLICT']);
    // Before it begins everything can change, also the kind.
    const changed = await staff(s, 'patch', `/offers/${id}`, {
      version: 1,
      kind: 'amount',
      amountOre: 3000,
      windows: [],
      startsOn: day(0),
    });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    expect(changed.body).toMatchObject({
      kind: 'amount',
      percent: null,
      amountOre: 3000,
      windows: [],
      status: 'running',
      begun: true,
      version: 2,
      lines: [{ offerPriceOre: 7000 }],
    });
    // Now it runs: the price is fixed, the rest is not.
    for (const body of [{ amountOre: 4000 }, { startsOn: day(2) }, { kind: 'percent', percent: 5 }])
      expect((await staff(s, 'patch', `/offers/${id}`, { version: 2, ...body })).body.code).toBe(
        'OFFER_STARTED',
      );
    const longer = await staff(s, 'patch', `/offers/${id}`, {
      version: 2,
      endsOn: day(9),
      nameDa: 'Ugens ret',
      combineWithCoupons: true,
      amountOre: 3000, // the same value is no change
    });
    expect(longer.body).toMatchObject({ endsOn: day(9), nameDa: 'Ugens ret', version: 3 });

    expect((await staff(s, 'post', `/offers/${id}/pause`)).body).toMatchObject({
      status: 'paused',
      period: null,
      version: 4,
    });
    // Pausing twice changes nothing.
    expect((await staff(s, 'post', `/offers/${id}/pause`)).body.version).toBe(4);
    expect((await staff(s, 'post', `/offers/${id}/resume`)).body.status).toBe('running');

    clock('12:00', 10);
    expect((await staff(s, 'get', `/offers/${id}`)).body.status).toBe('ended');
    for (const [method, path, body] of [
      ['patch', '', { version: 5, endsOn: day(20) }],
      ['post', '/pause', undefined],
      ['post', '/resume', undefined],
    ] as const) {
      const res = await staff(s, method, `/offers/${id}${path}`, body);
      expect([res.status, res.body.code]).toEqual([409, 'OFFER_ENDED']);
    }
    expect((await staff(s, 'delete', `/offers/${id}`)).status).toBe(204);
    expect((await staff(s, 'get', `/offers/${id}`)).status).toBe(404);
    expect((await staff(s, 'get', '/offers')).body.items).toEqual([]);

    const audits = await infra.deps.db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.entity, 'offer'), eq(auditLogs.entityId, id)));
    expect(audits.map((a) => a.action).sort()).toEqual([
      'offer.created',
      'offer.deleted',
      'offer.paused',
      'offer.paused',
      'offer.resumed',
      'offer.updated',
      'offer.updated',
    ]);
    expect(audits.every((a) => a.restaurantId === s.id && a.actorUserId)).toBe(true);
    const events = await infra.deps.db
      .select()
      .from(outbox)
      .where(and(eq(outbox.aggregateId, s.id), eq(outbox.eventType, 'menu.changed')));
    expect(events).toHaveLength(7);
  });

  it('an offer paused before it began begins when it is resumed', async () => {
    const s = await fx.shop();
    const o = await makeOffer(s, { startsOn: day(1), endsOn: day(9) });
    await staff(s, 'post', `/offers/${o.id}/pause`);
    clock('12:00', 4);
    const res = await staff(s, 'post', `/offers/${o.id}/resume`);
    expect(res.body).toMatchObject({ status: 'running', startsOn: day(4) });
  });

  it('refuses offers that make no sense', async () => {
    const s = await fx.shop();
    const other = await fx.shop();
    const pizza = await dish(s, 9000);
    const [small] = await sizes(s, pizza.id, [
      ['Lille', 9000],
      ['Stor', 14000],
    ]);
    const code = async (o: Record<string, unknown>) => {
      const res = await staff(s, 'post', '/offers', twenty(s, o));
      return [res.status, res.body.code, ...(res.body.errors ?? []).map((e: Issue) => e.path)];
    };
    interface Issue {
      path: string;
    }
    const price = (items: object[]) => ({ kind: 'price', percent: undefined, items });
    const bad = [400, 'VALIDATION_FAILED'];
    expect(await code({ startsOn: day(-1) })).toEqual([...bad, 'startsOn']);
    expect(await code({ endsOn: day(-1) })).toEqual([...bad, 'endsOn']);
    expect(await code({ endsOn: day(92) })).toEqual([...bad, 'endsOn']);
    expect(await code({ percent: undefined })).toEqual([...bad, 'percent']);
    expect(await code({ percent: 100 })).toEqual([...bad, 'percent']);
    expect(await code({ amountOre: 500 })).toEqual([...bad, 'amountOre']);
    expect(await code({ items: [] })).toEqual([...bad, 'items']);
    expect(await code({ items: [{ itemId: s.dish.id }, { itemId: s.dish.id }] })).toEqual([
      ...bad,
      'items',
    ]);
    expect(await code({ items: [{ itemId: s.dish.id, priceOre: 500 }] })).toEqual([
      ...bad,
      'items',
    ]);
    expect(await code(price([{ itemId: s.dish.id }]))).toEqual([...bad, 'items']);
    // Another restaurant's item, a size left out, a size that is not the item's.
    expect(await code({ items: [{ itemId: other.dish.id }] })).toEqual([...bad, 'items.0.itemId']);
    expect(await code(price([{ itemId: pizza.id, priceOre: 5000 }]))).toEqual([
      ...bad,
      'items.0.variantId',
    ]);
    expect(
      await code(price([{ itemId: s.dish.id, variantId: small!.id, priceOre: 5000 }])),
    ).toEqual([...bad, 'items.0.variantId']);
    // Hours: overlapping (also over midnight), more than three, none that ever comes.
    const w = (...h: string[]) => ({
      windows: h.map((x) => ({ from: x.split('-')[0], until: x.split('-')[1] })),
    });
    expect((await code(w('14:00-17:00', '16:00-18:00')))[1]).toBe('VALIDATION_FAILED');
    expect((await code(w('22:00-03:00', '02:00-04:00')))[1]).toBe('VALIDATION_FAILED');
    expect((await code(w('14:00-14:00')))[1]).toBe('VALIDATION_FAILED');
    expect((await code(w('08:00-09:00', '10:00-11:00', '12:00-13:00', '14:00-15:00')))[1]).toBe(
      'VALIDATION_FAILED',
    );
    expect(
      await code({
        startsOn: day(0),
        endsOn: day(0),
        windows: [{ from: '09:00', until: '11:00' }],
      }),
    ).toEqual([...bad, 'endsOn']);
    const weekday = ((new Date(`${day(3)}T12:00:00Z`).getUTCDay() + 6) % 7) + 1;
    expect(await code({ startsOn: day(0), endsOn: day(2), weekdays: [weekday] })).toEqual([
      ...bad,
      'endsOn',
    ]);
    // Not below the normal price.
    const high = await staff(
      s,
      'post',
      '/offers',
      twenty(s, price([{ itemId: s.dish.id, priceOre: 10000 }])),
    );
    expect([high.status, high.body.code]).toEqual([422, 'OFFER_NOT_LOWER']);
    expect(high.body.items).toEqual([{ itemId: s.dish.id, variantId: null }]);
    expect((await code({ kind: 'amount', percent: undefined, amountOre: 10000 }))[1]).toBe(
      'OFFER_NOT_LOWER',
    );
    expect(await infra.deps.db.select().from(offers).where(eq(offers.restaurantId, s.id))).toEqual(
      [],
    );
  });

  it('only owners and managers; never another restaurant’s offer', async () => {
    const s = await fx.shop();
    const other = await fx.shop();
    const o = await makeOffer(s);
    for (const role of ['cashier', 'kitchen', 'driver'] as const) {
      expect((await staff(s, 'get', '/offers', undefined, role)).status).toBe(403);
      expect((await staff(s, 'post', '/offers', twenty(s), role)).status).toBe(403);
      expect((await staff(s, 'post', `/offers/${o.id}/pause`, undefined, role)).status).toBe(403);
    }
    expect((await staff(s, 'get', '/offers', undefined, 'manager')).status).toBe(200);
    expect((await staff(other, 'get', `/offers/${o.id}`)).status).toBe(404);
    expect((await staff(other, 'delete', `/offers/${o.id}`)).status).toBe(404);
    expect(
      (await staff(other, 'patch', `/offers/${o.id}`, { version: 1, nameDa: 'x' })).status,
    ).toBe(404);
  });

  it('the preview shows prices, before prices and warnings, and saves nothing', async () => {
    const s = await fx.shop();
    const fresh = await dish(s, 5000);
    // As if it had been put on the menu ten days ago.
    await infra.deps.db
      .update(menuPriceHistory)
      .set({ validFrom: copenhagenToUtc(day(-10), 0) })
      .where(eq(menuPriceHistory.itemId, fresh.id));
    const { nameDa: _name, ...form } = twenty(s, {
      items: [{ itemId: s.dish.id }, { itemId: fresh.id }],
      windows: [{ from: '14:00', until: '17:00' }],
    });
    const preview = async (extra: object = {}) => {
      const res = await staff(s, 'post', '/offers/preview', { ...form, ...extra });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return res.body as {
        lines: { itemId: string; offerPriceOre: number; beforePriceOre: number | null }[];
        first: { startsAt: string };
        warnings: { code: string }[];
      };
    };
    const p = await preview();
    expect(p.first.startsAt).toBe(copenhagenToUtc(day(0), 14 * 60).toISOString());
    expect(p.lines.map((l) => [l.itemId, l.offerPriceOre, l.beforePriceOre])).toEqual([
      [s.dish.id, 8000, 10000],
      [fresh.id, 4000, null],
    ]);
    expect(p.warnings).toEqual([
      { code: 'NO_BEFORE_PRICE', reason: 'HISTORY', itemIds: [fresh.id] },
    ]);
    // Two months: the discount goes on, the before price does not.
    expect((await preview({ endsOn: day(60) })).warnings).toContainEqual(
      expect.objectContaining({ code: 'BEFORE_PRICE_ENDS' }),
    );

    const evening = await makeOffer(s, { windows: [{ from: '18:00', until: '22:00' }] });
    expect((await preview()).warnings.map((w) => w.code)).not.toContain('OVERLAPS');
    const late = { windows: [{ from: '21:00', until: '23:00' }] };
    expect((await preview(late)).warnings).toContainEqual({
      code: 'OVERLAPS',
      offers: [{ id: evening.id, nameDa: 'Happy hour', nameEn: null }],
    });
    // Editing an offer does not warn about itself.
    expect(
      (await preview({ ...late, offerId: evening.id })).warnings.map((w) => w.code),
    ).not.toContain('OVERLAPS');

    await infra.deps.db.execute(
      sql`update opening_hours set opens_at = '16:00', closes_at = '23:00' where restaurant_id = ${s.id}`,
    );
    const lunch = await preview({ windows: [{ from: '11:00', until: '14:00' }] });
    // Today's hours count from now on (12:00), and it is closed until 16:00 every day.
    expect(lunch.warnings).toContainEqual(expect.objectContaining({ code: 'CLOSED', all: true }));
    expect((await preview()).warnings.map((w) => w.code)).not.toContain('CLOSED');

    const saved = await infra.deps.db
      .select({ id: offers.id })
      .from(offers)
      .where(inArray(offers.restaurantId, [s.id]));
    expect(saved.map((o) => o.id)).toEqual([evening.id]);
  });
});

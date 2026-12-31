import { randomInt } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { Express } from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { GeoPoint } from '../../src/models/columns.js';
import { openingHours, restaurantCuisines, specialHours } from '../../src/models/hours.js';
import { itemVariants, menuCategories, menuItems } from '../../src/models/menu.js';
import { restaurantRatingStats } from '../../src/models/reviews.js';
import { merchants, restaurants } from '../../src/models/merchants.js';
import { deliveryZones } from '../../src/models/zones.js';
import { SYSTEM_ACTOR } from '../../src/services/audit.service.js';
import { createZoneService } from '../../src/services/zone.service.js';
import { toCopenhagenParts } from '../../src/utils/time.js';
import { insertReadyLogo } from '../helpers/media-fixtures.js';
import { startTestInfra, type TestInfra } from '../helpers/test-app.js';

let infra: TestInfra;
let app: Express;

beforeAll(async () => {
  infra = await startTestInfra();
  app = infra.makeApp();
});

afterAll(async () => {
  await infra?.stop();
});

// ---------- helpers ----------

const M_PER_DEG_LAT = 111_320;
const offset = (p: GeoPoint, north: number, east: number): GeoPoint => ({
  lat: p.lat + north / M_PER_DEG_LAT,
  lng: p.lng + east / (M_PER_DEG_LAT * Math.cos((p.lat * Math.PI) / 180)),
});
/** Each test works around its own spot, ≥ 40 km from the others (pickup radius is 8 km). */
let spotNo = 0;
const nextSpot = (): GeoPoint => {
  const n = spotNo++;
  return { lat: 55.0 + Math.floor(n / 6) * 0.5, lng: 9.0 + (n % 6) * 0.9 };
};

let seq = 0;

type Hours = 'always' | 'closed-today' | 'none';

async function restaurant(
  name: string,
  at: GeoPoint,
  opts: {
    status?: 'live' | 'draft' | 'paused';
    merchantStatus?: 'verified' | 'suspended';
    delivery?: boolean;
    pickup?: boolean;
    zones?: {
      radiusM: number;
      deliveryFeeOre: number;
      minOrderOre?: number;
      extraMinutes?: number;
    }[];
    hours?: Hours;
    cuisines?: string[];
    dishes?: string[];
    prepMinutes?: number;
    pausedUntil?: Date;
  } = {},
) {
  const [merchant] = await infra.deps.db
    .insert(merchants)
    .values({
      legalName: `${name} ApS`,
      cvr: String(randomInt(10_000_000, 99_999_999)),
      status: opts.merchantStatus ?? 'verified',
    })
    .returning();
  const [r] = await infra.deps.db
    .insert(restaurants)
    .values({
      merchantId: merchant!.id,
      name,
      slug: `disc-${seq++}-${Date.now()}`,
      status: 'draft',
      location: at,
      addressStreet: 'Testvej 1',
      addressPostcode: '8000',
      addressCity: 'Aarhus C',
      deliveryEnabled: opts.delivery ?? true,
      pickupEnabled: opts.pickup ?? true,
      currentPrepMinutes: opts.prepMinutes ?? 20,
    })
    .returning();
  const zones = createZoneService({ db: infra.deps.db });
  const scope = { restaurantId: r!.id, merchantId: merchant!.id };
  for (const [i, z] of (opts.zones ?? [{ radiusM: 3000, deliveryFeeOre: 2900 }]).entries()) {
    await zones.create(
      scope,
      {
        kind: 'radius',
        name: `Zone ${i}`,
        radiusM: z.radiusM,
        deliveryFeeOre: z.deliveryFeeOre,
        minOrderOre: z.minOrderOre ?? 0,
        extraMinutes: z.extraMinutes ?? 0,
        priority: i,
        active: true,
      },
      SYSTEM_ACTOR,
    );
  }
  const hours = opts.hours ?? 'always';
  if (hours !== 'none') {
    await infra.deps.db.insert(openingHours).values(
      [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({
        restaurantId: r!.id,
        weekday,
        opensAt: '00:00',
        closesAt: '24:00',
      })),
    );
  }
  if (hours === 'closed-today') {
    await infra.deps.db.insert(specialHours).values({
      restaurantId: r!.id,
      date: toCopenhagenParts(new Date()).date,
      closed: true,
    });
  }
  if (opts.cuisines?.length) {
    await infra.deps.db
      .insert(restaurantCuisines)
      .values(opts.cuisines.map((cuisineCode) => ({ restaurantId: r!.id, cuisineCode })));
  }
  const [category] = await infra.deps.db
    .insert(menuCategories)
    .values({ restaurantId: r!.id, nameDa: 'Menu' })
    .returning();
  for (const dish of opts.dishes ?? ['Testret']) {
    await infra.deps.db.insert(menuItems).values({
      restaurantId: r!.id,
      categoryId: category!.id,
      nameDa: dish,
      basePriceOre: 9900,
      allergensDeclaredAt: new Date(),
    });
  }
  await infra.deps.db
    .update(restaurants)
    .set({ status: opts.status ?? 'live', pausedUntil: opts.pausedUntil ?? null })
    .where(eq(restaurants.id, r!.id));
  return { ...r!, merchantId: merchant!.id };
}

type Card = {
  id: string;
  name: string;
  slug: string;
  distanceM: number;
  status: { open: boolean; nextOpenAt: string | null };
  modes: { delivery: boolean; pickup: boolean };
  deliveryFeeOre: number | null;
  minOrderOre: number | null;
  etaMin: number;
  etaMax: number;
  badges: string[];
  cuisines: { code: string }[];
  logo: unknown;
};

const list = (p: GeoPoint, query: Record<string, string | number | boolean> = {}) =>
  request(app)
    .get('/api/v1/restaurants')
    .query({ lat: p.lat, lng: p.lng, ...query });
const names = (res: request.Response) => (res.body.items as Card[]).map((c) => c.name);

// ---------- tests ----------

describe('discovery · delivery and pickup', () => {
  it('delivery lists restaurants whose zone covers the point, with fee, minimum and ETA', async () => {
    const spot = nextSpot();
    await restaurant('Inside', spot, {
      zones: [
        { radiusM: 2000, deliveryFeeOre: 1900, minOrderOre: 10000 },
        { radiusM: 6000, deliveryFeeOre: 4900, minOrderOre: 20000, extraMinutes: 10 },
      ],
    });
    // 5 km east: only its 6 km zone reaches the customer below.
    await restaurant('Far', offset(spot, 0, 5000), {
      zones: [{ radiusM: 2000, deliveryFeeOre: 0 }],
    });
    const customer = offset(spot, 0, 1000);

    const res = await list(customer);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(names(res)).toEqual(['Inside']);
    const card = res.body.items[0] as Card;
    expect(card).toMatchObject({
      deliveryFeeOre: 1900,
      minOrderOre: 10000,
      modes: { delivery: true, pickup: true },
      status: { open: true },
    });
    expect(card.distanceM).toBeGreaterThan(950);
    expect(card.distanceM).toBeLessThan(1050);
    // 20 min prep + 1 km at 15 km/h (4 min) = 24 → 25, shown as 25–35.
    expect([card.etaMin, card.etaMax]).toEqual([25, 35]);
    expect(card).not.toHaveProperty('merchantId');

    // 4 km from Inside: the outer zone applies (fee, minimum, +10 min).
    const outer = (await list(offset(spot, 0, -4000))).body.items as Card[];
    expect(outer.map((c) => c.name)).toEqual(['Inside']);
    // 20 + 10 + 16 = 46 → 50.
    expect(outer[0]).toMatchObject({ deliveryFeeOre: 4900, minOrderOre: 20000, etaMin: 50 });
  });

  it('pickup lists restaurants within 8 km offering pickup; ETA is the prep time', async () => {
    const spot = nextSpot();
    await restaurant('Near pickup', offset(spot, 0, 3000), { prepMinutes: 15 });
    await restaurant('No pickup', offset(spot, 0, 1000), { pickup: false });
    await restaurant('Too far', offset(spot, 0, 9000));
    const res = await list(spot, { mode: 'pickup' });
    expect(names(res)).toEqual(['Near pickup']);
    expect(res.body.items[0]).toMatchObject({
      deliveryFeeOre: null,
      minOrderOre: null,
      etaMin: 15,
      etaMax: 25,
      modes: { delivery: false, pickup: true },
    });
  });

  it('leaves out drafts, unverified merchants, delivery off, inactive zones and busy pauses', async () => {
    const spot = nextSpot();
    await restaurant('Visible', spot);
    await restaurant('Draft', spot, { status: 'draft' });
    await restaurant('Paused status', spot, { status: 'paused' });
    await restaurant('Suspended merchant', spot, { merchantStatus: 'suspended' });
    await restaurant('No delivery', spot, { delivery: false });
    await restaurant('Busy pause', spot, { pausedUntil: new Date(Date.now() + 30 * 60_000) });
    await restaurant('Pause over', spot, { pausedUntil: new Date(Date.now() - 60_000) });
    const inactive = await restaurant('Zone off', spot);
    await infra.deps.db
      .update(deliveryZones)
      .set({ active: false })
      .where(eq(deliveryZones.restaurantId, inactive.id));
    expect(names(await list(spot)).sort()).toEqual(['Pause over', 'Visible']);
    expect(names(await list(spot, { mode: 'pickup' })).sort()).toEqual([
      'No delivery',
      'Pause over',
      'Visible',
      'Zone off',
    ]);
  });

  it('a paused restaurant disappears at once and comes back on resume', async () => {
    const spot = nextSpot();
    const r = await restaurant('Pausable', spot);
    expect(names(await list(spot))).toEqual(['Pausable']);
    await infra.deps.db
      .update(restaurants)
      .set({ pausedUntil: new Date(Date.now() + 20 * 60_000) })
      .where(eq(restaurants.id, r.id));
    expect(names(await list(spot))).toEqual([]);
    await infra.deps.db
      .update(restaurants)
      .set({ pausedUntil: null })
      .where(eq(restaurants.id, r.id));
    expect(names(await list(spot))).toEqual(['Pausable']);
  });

  it('suggests pickup when nothing delivers but pickup is nearby', async () => {
    const spot = nextSpot();
    await restaurant('Pickup only nearby', offset(spot, 0, 5000), {
      zones: [{ radiusM: 1000, deliveryFeeOre: 0 }],
    });
    const res = await list(spot);
    expect(res.body).toMatchObject({ items: [], total: 0, suggestPickup: true });
    const empty = await list(nextSpot());
    expect(empty.body.suggestPickup).toBe(false);
  });
});

describe('discovery · ordering, filters, paging', () => {
  it('open first, then closed by next opening; recommended = ETA', async () => {
    const spot = nextSpot();
    await restaurant('Slow open', spot, { prepMinutes: 45 });
    await restaurant('Fast open', offset(spot, 0, 500), { prepMinutes: 10 });
    await restaurant('Closed today', spot, { hours: 'closed-today' });
    await restaurant('No hours', spot, { hours: 'none' });
    const res = await list(spot);
    expect(names(res)).toEqual(['Fast open', 'Slow open', 'Closed today', 'No hours']);
    const closed = (res.body.items as Card[])[2]!;
    expect(closed.status.open).toBe(false);
    expect(closed.status.nextOpenAt).not.toBeNull();

    // openNow keeps only the open ones.
    expect(names(await list(spot, { openNow: true }))).toEqual(['Fast open', 'Slow open']);
  });

  it('sort by distance and by delivery fee; free delivery and max minimum order', async () => {
    const spot = nextSpot();
    await restaurant('Cheap far', offset(spot, 0, 2000), {
      zones: [{ radiusM: 4000, deliveryFeeOre: 0, minOrderOre: 15000 }],
    });
    await restaurant('Pricey near', spot, {
      zones: [{ radiusM: 4000, deliveryFeeOre: 3900, minOrderOre: 5000 }],
    });
    expect(names(await list(spot, { sort: 'distance' }))).toEqual(['Pricey near', 'Cheap far']);
    expect(names(await list(spot, { sort: 'delivery_fee' }))).toEqual(['Cheap far', 'Pricey near']);
    const free = await list(spot, { freeDelivery: true });
    expect(names(free)).toEqual(['Cheap far']);
    expect((free.body.items as Card[])[0]!.badges).toEqual(['free_delivery']);
    expect(names(await list(spot, { maxMinOrder: 10000 }))).toEqual(['Pricey near']);
    // Delivery-only filters make no sense for pickup.
    expect((await list(spot, { mode: 'pickup', freeDelivery: true })).status).toBe(400);
    expect((await list(spot, { mode: 'pickup', sort: 'delivery_fee' })).status).toBe(400);
  });

  it('filters by cuisine (any of several) and shows cuisines and the logo', async () => {
    const spot = nextSpot();
    const pizza = await restaurant('Pizza place', spot, { cuisines: ['pizza'] });
    await insertReadyLogo(infra.deps.db, pizza.id);
    await restaurant('Sushi place', spot, { cuisines: ['sushi'] });
    await restaurant('Thai place', spot, { cuisines: ['thai'] });
    expect(names(await list(spot, { cuisine: 'pizza' }))).toEqual(['Pizza place']);
    const two = await list(spot, { cuisine: 'pizza,sushi', sort: 'distance' });
    expect(names(two).sort()).toEqual(['Pizza place', 'Sushi place']);
    const card = (two.body.items as Card[]).find((c) => c.name === 'Pizza place')!;
    expect(card.cuisines.map((c) => c.code)).toEqual(['pizza']);
    expect(card.logo).not.toBeNull();
    expect((await list(spot, { cuisine: 'not a code!' })).status).toBe(400);
  });

  it('pages of 20 with an opaque cursor', async () => {
    const spot = nextSpot();
    for (let i = 0; i < 23; i++) {
      await restaurant(`R${String(i).padStart(2, '0')}`, offset(spot, i * 10, 0));
    }
    const first = await list(spot, { sort: 'distance' });
    expect(first.body.items).toHaveLength(20);
    expect(first.body.total).toBe(23);
    expect(first.body.nextCursor).toEqual(expect.any(String));
    const second = await list(spot, { sort: 'distance', cursor: first.body.nextCursor });
    expect(names(second)).toEqual(['R20', 'R21', 'R22']);
    expect(second.body.nextCursor).toBeNull();
    expect((await list(spot, { cursor: 'garbage' })).status).toBe(400);
  });

  it('validates the point: inside Denmark, both coordinates', async () => {
    expect(
      (await request(app).get('/api/v1/restaurants').query({ lat: 48.85, lng: 2.35 })).status,
    ).toBe(400);
    expect((await request(app).get('/api/v1/restaurants').query({ lat: 56 })).status).toBe(400);
  });
});

describe('discovery · search', () => {
  it('finds by restaurant name, cuisine and dish, with Danish letters and near spellings', async () => {
    const spot = nextSpot();
    await restaurant('Pizzeria Napoli', spot, { cuisines: ['pizza'], dishes: ['Margherita'] });
    await restaurant('Mumbai House', spot, {
      cuisines: ['indian'],
      dishes: ['Butter chicken', 'Garlic naan', 'Mango lassi'],
    });
    await restaurant('Aamanns Smørrebrød', spot, { dishes: ['Æggesalat', 'Rødspætte'] });

    const search = (q: string) =>
      request(app).get('/api/v1/search').query({ lat: spot.lat, lng: spot.lng, q });
    const restaurantsOf = (res: request.Response) =>
      (res.body.items as { restaurant: Card }[]).map((i) => i.restaurant.name);

    // "pizzaria" (a common misspelling) still finds the Pizzeria, by name and cuisine.
    const pizza = await search('pizzaria');
    expect(pizza.status).toBe(200);
    expect(restaurantsOf(pizza)).toEqual(['Pizzeria Napoli']);
    expect(pizza.body.items[0].matchedOn).toContain('name');

    const butter = await search('butter chicken');
    expect(restaurantsOf(butter)).toEqual(['Mumbai House']);
    expect(butter.body.items[0]).toMatchObject({
      matchedOn: ['dish'],
      dishes: [{ nameDa: 'Butter chicken', basePriceOre: 9900 }],
    });

    expect(restaurantsOf(await search('indisk'))).toEqual(['Mumbai House']); // cuisine (da)
    expect(restaurantsOf(await search('smørrebrød'))).toEqual(['Aamanns Smørrebrød']);
    expect(restaurantsOf(await search('ÆGGESALAT'))).toEqual(['Aamanns Smørrebrød']);
    expect(restaurantsOf(await search('sushi'))).toEqual([]);
    // LIKE wildcards in the query are literal.
    expect(restaurantsOf(await search('%%'))).toEqual([]);
    expect((await search('a')).status).toBe(400);
  });

  it('q on the list narrows it; unavailable or undeclared dishes do not match', async () => {
    const spot = nextSpot();
    const r = await restaurant('Burger Bar', spot, {
      cuisines: ['burger'],
      dishes: ['Cheeseburger'],
    });
    await restaurant('Salad Bar', spot, { dishes: ['Caesar salat'] });
    expect(names(await list(spot, { q: 'cheeseburger' }))).toEqual(['Burger Bar']);
    const [category] = await infra.deps.db
      .select()
      .from(menuCategories)
      .where(eq(menuCategories.restaurantId, r.id));
    await infra.deps.db.insert(menuItems).values([
      {
        restaurantId: r.id,
        categoryId: category!.id,
        nameDa: 'Hemmelig ret',
        basePriceOre: 1,
        isAvailable: false,
        allergensDeclaredAt: new Date(),
      },
      { restaurantId: r.id, categoryId: category!.id, nameDa: 'Udeklareret ret', basePriceOre: 1 },
    ]);
    expect(names(await list(spot, { q: 'hemmelig' }))).toEqual([]);
    expect(names(await list(spot, { q: 'udeklareret' }))).toEqual([]);
  });
});

describe('discovery · F26 price and rating', () => {
  /** Adds an orderable dish with a base price and optional variant prices. */
  async function dish(
    restaurantId: string,
    nameDa: string,
    basePriceOre: number,
    variants: number[] = [],
  ) {
    const [category] = await infra.deps.db
      .select()
      .from(menuCategories)
      .where(eq(menuCategories.restaurantId, restaurantId));
    const [item] = await infra.deps.db
      .insert(menuItems)
      .values({
        restaurantId,
        categoryId: category!.id,
        nameDa,
        basePriceOre,
        allergensDeclaredAt: new Date(),
      })
      .returning();
    if (variants.length) {
      await infra.deps.db.insert(itemVariants).values(
        variants.map((priceOre, i) => ({
          restaurantId,
          itemId: item!.id,
          nameDa: `Str ${i}`,
          priceOre,
          isDefault: i === 0,
        })),
      );
    }
  }
  type Hit = { restaurant: Card; dishes: { nameDa: string; fromPriceOre: number }[] };
  const search = (p: GeoPoint, query: Record<string, string>) =>
    request(app)
      .get('/api/v1/search')
      .query({ lat: p.lat, lng: p.lng, ...query });
  const hits = (res: request.Response) =>
    (res.body.items as Hit[]).map((h) => [h.restaurant.name, h.dishes.map((d) => d.fromPriceOre)]);

  it('search: price range on the from-price (cheapest variant), price sorts, ties', async () => {
    const spot = nextSpot();
    const alfa = await restaurant('Alfa', spot, { dishes: [] });
    const beta = await restaurant('Beta', spot, { dishes: [] });
    const gamma = await restaurant('Gamma', spot, { dishes: [] });
    const name = await restaurant('Pizza Hytten', spot, { dishes: [] }); // matches by name only
    await dish(alfa.id, 'Pizza Margherita', 7900);
    await dish(alfa.id, 'Pizza Bianca', 12000);
    // Base 150 kr., but from 60 kr. (variants); modifiers are not involved.
    await dish(beta.id, 'Pizza Familie', 15000, [16000, 6000]);
    await dish(gamma.id, 'Pizza Diavola', 9500);
    void name;

    const relevance = await search(spot, { q: 'pizza' });
    expect(relevance.status).toBe(200);
    expect(relevance.body.items[0].restaurant.name).toBe('Pizza Hytten');
    const beta0 = (relevance.body.items as Hit[]).find((h) => h.restaurant.name === 'Beta')!;
    expect(beta0.dishes[0]).toMatchObject({
      basePriceOre: 15000,
      fromPriceOre: 6000,
      hasSizes: true,
    });

    expect(hits(await search(spot, { q: 'pizza', sort: 'price_asc' }))).toEqual([
      ['Beta', [6000]],
      ['Alfa', [7900, 12000]],
      ['Gamma', [9500]],
      ['Pizza Hytten', []],
    ]);
    expect(hits(await search(spot, { q: 'pizza', sort: 'price_desc' }))).toEqual([
      ['Alfa', [12000, 7900]],
      ['Gamma', [9500]],
      ['Beta', [6000]],
      ['Pizza Hytten', []],
    ]);
    // A range: only restaurants with a matching dish in it (the name match alone is not enough).
    expect(
      hits(await search(spot, { q: 'pizza', minPriceOre: '7000', maxPriceOre: '10000' })),
    ).toEqual([
      ['Alfa', [7900]],
      ['Gamma', [9500]],
    ]);
    expect(hits(await search(spot, { q: 'pizza', maxPriceOre: '6000' }))).toEqual([
      ['Beta', [6000]],
    ]);
    expect((await search(spot, { q: 'pizza', minPriceOre: '2', maxPriceOre: '1' })).status).toBe(
      400,
    );

    // Same price: relevance, then name, then id.
    const delta = await restaurant('Delta', spot, { dishes: [] });
    await dish(delta.id, 'Pizza Diavola', 9500);
    const asc = hits(await search(spot, { q: 'pizza diavola', sort: 'price_asc' }));
    expect(asc.slice(0, 2)).toEqual([
      ['Delta', [9500]],
      ['Gamma', [9500]],
    ]);
  });

  it('list: minRating keeps shown ratings only; sort=rating with ties; open first', async () => {
    const spot = nextSpot();
    const rated = async (
      label: string,
      stats: { reviewCount: number; ratingSum: number } | null,
      opts: Parameters<typeof restaurant>[2] = {},
    ) => {
      const r = await restaurant(label, spot, opts);
      if (stats)
        await infra.deps.db.insert(restaurantRatingStats).values({ restaurantId: r.id, ...stats });
      return r;
    };
    await rated('Fire-seks', { reviewCount: 5, ratingSum: 23 }); // 4.6 from 5
    await rated('Fire-fem', { reviewCount: 10, ratingSum: 45 }); // 4.5 from 10
    await rated('Skjult', { reviewCount: 4, ratingSum: 20 }); // 5.0 but only 4 reviews: hidden
    await rated('Fire', { reviewCount: 6, ratingSum: 24 }); // 4.0
    await rated('Tre', { reviewCount: 8, ratingSum: 24 }); // 3.0
    await rated('Ingen', null);
    await rated('Fire-seks mange', { reviewCount: 9, ratingSum: 41 }); // 4.6 from 9
    await rated('Lukket fem', { reviewCount: 20, ratingSum: 100 }, { hours: 'closed-today' });

    const byRating = await list(spot, { sort: 'rating' });
    expect(byRating.status).toBe(200);
    expect(names(byRating)).toEqual([
      'Fire-seks mange',
      'Fire-seks',
      'Fire-fem',
      'Fire',
      'Tre',
      // no shown rating: by ETA, distance, then name
      'Ingen',
      'Skjult',
      'Lukket fem', // closed restaurants always after open ones
    ]);
    const atLeast4 = await list(spot, { minRating: 4 });
    expect(names(atLeast4).sort()).toEqual(
      ['Fire', 'Fire-fem', 'Fire-seks', 'Fire-seks mange', 'Lukket fem'].sort(),
    );
    expect(
      (atLeast4.body.items as { rating: { average: number } }[]).every(
        (c) => c.rating.average >= 4,
      ),
    ).toBe(true);
    expect(names(await list(spot, { minRating: 5 }))).toEqual(['Lukket fem']);
    expect((await list(spot, { minRating: 0 })).status).toBe(400);
  });
});

describe('discovery · restaurant page with a point', () => {
  it('adds eligibility for delivery and pickup', async () => {
    const spot = nextSpot();
    const r = await restaurant('Detail', spot, {
      zones: [{ radiusM: 3000, deliveryFeeOre: 2900, minOrderOre: 10000 }],
    });
    const page = (p?: GeoPoint) =>
      request(app)
        .get(`/api/v1/restaurants/${r.slug}`)
        .query(p ? { lat: p.lat, lng: p.lng } : {});

    const plain = await page();
    expect(plain.body).not.toHaveProperty('eligibility');
    expect(plain.headers['cache-control']).toMatch(/^public/);

    const inside = await page(offset(spot, 1000, 0));
    expect(inside.headers['cache-control']).toBe('private, no-store');
    expect(inside.body.eligibility).toEqual({
      delivery: {
        ok: true,
        reason: null,
        deliveryFeeOre: 2900,
        minOrderOre: 10000,
        etaMin: 25,
        etaMax: 35,
      },
      pickup: { ok: true, reason: null, distanceM: expect.any(Number), etaMin: 20, etaMax: 30 },
    });

    const outside = await page(offset(spot, 5000, 0));
    expect(outside.body.eligibility.delivery).toMatchObject({ ok: false, reason: 'OUT_OF_AREA' });
    expect(
      (await request(app).get(`/api/v1/restaurants/${r.slug}`).query({ lat: 56 })).status,
    ).toBe(400);
  });
});

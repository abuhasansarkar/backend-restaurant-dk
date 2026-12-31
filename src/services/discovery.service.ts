import { and, asc, eq, gte, inArray, isNull, lte, or, sql, type SQL } from 'drizzle-orm';
import { ratingsFor } from './review.service.js';
import type { SearchSort } from '../validators/discovery.validators.js';
import type { Db } from '../config/db.js';
import { getSetting } from './settings.service.js';
import { serviceAreaFor } from './admin-catalog.service.js';
import {
  DELIVERY_SPEED_KMH,
  DISCOVERY_PAGE_SIZE,
  ETA_RANGE_MIN,
  ETA_STEP_MIN,
  SEARCH_DISHES_PER_RESTAURANT,
  SEARCH_LIMIT,
  SEARCH_SIMILARITY,
} from '../config/discovery.js';
import type { GeoPoint } from '../models/columns.js';
import { cuisines, openingHours, restaurantCuisines, specialHours } from '../models/hours.js';
import type { Media } from '../models/media.js';
import { merchants, restaurants, type Restaurant } from '../models/merchants.js';
import { deliveryZones } from '../models/zones.js';
import type { DbOrTx } from '../repositories/users.repository.js';
import { distanceMeters } from '../utils/geo.js';
import { addDays, toCopenhagenParts } from '../utils/time.js';
import type {
  DiscoveryMode,
  DiscoveryQuery,
  DiscoverySort,
  SearchQuery,
} from '../validators/discovery.validators.js';
import {
  computeStatus,
  type RestaurantStatusResult,
  type ServiceStatus,
  type SpecialEntry,
  type WeeklyInterval,
} from './hours.js';
import { attachedMedia } from './media.service.js';
import { itemsOnOffer } from './offer-book.service.js';
import { specialEntry, weeklyRow } from './restaurant-profile.service.js';
import { matchZone, pointSql, type ZonePricing } from './zone.service.js';

type CuisineTag = { code: string; nameDa: string; nameEn: string };

interface Candidate {
  restaurant: Restaurant;
  distanceM: number;
  /** Delivery: the zone that applies to the point (lowest priority). */
  zone: ZonePricing | null;
}

export interface DiscoveryCard {
  restaurant: Restaurant;
  distanceM: number;
  mode: DiscoveryMode;
  zone: ZonePricing | null;
  /** The requested mode's service status (open now, accepting orders, next opening). */
  service: ServiceStatus | null;
  status: RestaurantStatusResult;
  etaMin: number;
  etaMax: number;
  modes: { delivery: boolean; pickup: boolean };
  cuisines: CuisineTag[];
  logo: Media | null;
  cover: Media | null;
  /** F23: shown from 5 reviews in the last 12 months; null until then. */
  rating?: { average: number; count: number } | null;
  /** F42: something on the menu is on offer right now. */
  onOffer?: boolean;
}

export interface SearchDish {
  id: string;
  restaurantId: string;
  nameDa: string;
  nameEn: string | null;
  basePriceOre: number;
  /** F26: lowest variant price, or the base price without variants (no modifiers). F42: now. */
  fromPriceOre: number;
  /** F42: that price is an offer's. */
  onOffer: boolean;
  /** More than one size, so the price is a "from" price. */
  hasSizes: boolean;
  score: number;
}

/** F26: which dishes a search shows per restaurant, and in which order. */
export interface DishOptions {
  minPriceOre?: number;
  maxPriceOre?: number;
  sort?: SearchSort;
}

/**
 * Listed: live, merchant verified, no running busy pause. A paused restaurant leaves the list
 * at once (nothing here is cached); its own page still shows it as paused (F06).
 */
const listed = (at: Date) =>
  and(
    eq(restaurants.status, 'live'),
    eq(merchants.status, 'verified'),
    or(isNull(restaurants.pausedUntil), lte(restaurants.pausedUntil, at)),
  );

const distanceTo = (point: GeoPoint) =>
  sql<number>`ST_Distance(${restaurants.location}, ${pointSql(point)})::float8`;

/** Restaurants with an active zone covering the point, with that zone (F10). */
async function deliveryCandidates(db: Db, point: GeoPoint, at: Date): Promise<Candidate[]> {
  const rows = await db
    .selectDistinctOn([restaurants.id], {
      restaurant: restaurants,
      distanceM: distanceTo(point),
      zoneId: deliveryZones.id,
      zoneName: deliveryZones.name,
      deliveryFeeOre: deliveryZones.deliveryFeeOre,
      minOrderOre: deliveryZones.minOrderOre,
      extraMinutes: deliveryZones.extraMinutes,
      priority: deliveryZones.priority,
    })
    .from(deliveryZones)
    .innerJoin(restaurants, eq(restaurants.id, deliveryZones.restaurantId))
    .innerJoin(merchants, eq(merchants.id, restaurants.merchantId))
    .where(
      and(
        eq(deliveryZones.active, true),
        eq(restaurants.deliveryEnabled, true),
        listed(at),
        sql`ST_Covers(${deliveryZones.area}, ${pointSql(point)})`,
      ),
    )
    .orderBy(restaurants.id, asc(deliveryZones.priority), asc(deliveryZones.createdAt));
  return rows.map((r) => ({
    restaurant: r.restaurant,
    distanceM: Number(r.distanceM),
    zone: {
      id: r.zoneId,
      restaurantId: r.restaurant.id,
      name: r.zoneName,
      deliveryFeeOre: r.deliveryFeeOre,
      minOrderOre: r.minOrderOre,
      extraMinutes: r.extraMinutes,
      priority: r.priority,
    },
  }));
}

/** Restaurants with pickup within the browse radius. */
async function pickupCandidates(db: Db, point: GeoPoint, at: Date): Promise<Candidate[]> {
  const radius = await getSetting(db, 'discovery.pickup_radius_m');
  const rows = await db
    .select({ restaurant: restaurants, distanceM: distanceTo(point) })
    .from(restaurants)
    .innerJoin(merchants, eq(merchants.id, restaurants.merchantId))
    .where(
      and(
        eq(restaurants.pickupEnabled, true),
        listed(at),
        sql`ST_DWithin(${restaurants.location}, ${pointSql(point)}, ${radius})`,
      ),
    );
  return rows.map((r) => ({
    restaurant: r.restaurant,
    distanceM: Number(r.distanceM),
    zone: null,
  }));
}

/** Weekly and special hours of many restaurants (yesterday … +8 days, as the profile does). */
export async function hoursFor(db: DbOrTx, ids: string[], at: Date) {
  const out = new Map<string, { weekly: WeeklyInterval[]; specials: SpecialEntry[] }>();
  if (ids.length === 0) return out;
  for (const id of ids) out.set(id, { weekly: [], specials: [] });
  const today = toCopenhagenParts(at).date;
  const weekly = await db
    .select()
    .from(openingHours)
    .where(inArray(openingHours.restaurantId, ids))
    .orderBy(asc(openingHours.weekday), asc(openingHours.opensAt));
  const specials = await db
    .select()
    .from(specialHours)
    .where(
      and(
        inArray(specialHours.restaurantId, ids),
        gte(specialHours.date, addDays(today, -1)),
        lte(specialHours.date, addDays(today, 8)),
      ),
    )
    .orderBy(asc(specialHours.date), asc(specialHours.opensAt));
  for (const w of weekly) out.get(w.restaurantId)!.weekly.push(weeklyRow(w));
  for (const s of specials) out.get(s.restaurantId)!.specials.push(specialEntry(s));
  return out;
}

async function cuisinesFor(db: DbOrTx, ids: string[]) {
  const out = new Map<string, CuisineTag[]>();
  if (ids.length === 0) return out;
  const rows = await db
    .select({
      restaurantId: restaurantCuisines.restaurantId,
      code: cuisines.code,
      nameDa: cuisines.nameDa,
      nameEn: cuisines.nameEn,
    })
    .from(restaurantCuisines)
    .innerJoin(cuisines, eq(cuisines.code, restaurantCuisines.cuisineCode))
    .where(inArray(restaurantCuisines.restaurantId, ids))
    .orderBy(asc(cuisines.sort));
  for (const { restaurantId, ...tag } of rows) {
    out.set(restaurantId, [...(out.get(restaurantId) ?? []), tag]);
  }
  return out;
}

// ---------- text search (pg_trgm) ----------

const likePattern = (q: string) => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/** 1 when the text contains the query, else the best word similarity (0–1). */
const textScore = (q: string, col: SQL) =>
  sql`greatest(case when ${col} ilike ${likePattern(q)} then 1.0 else 0 end, word_similarity(${q}, coalesce(${col}, '')))`;

const idList = (ids: string[]) =>
  sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`, `,
  );

/** Name and cuisine scores per restaurant. */
async function restaurantScores(db: Db, ids: string[], q: string) {
  if (ids.length === 0) return new Map<string, { name: number; cuisine: number }>();
  const res = await db.execute<{ id: string; name: number; cuisine: number }>(sql`
    SELECT r.id,
      ${textScore(q, sql`r.name`)}::float8 AS name,
      coalesce((
        SELECT max(greatest(${textScore(q, sql`c.name_da`)}, ${textScore(q, sql`c.name_en`)}))
        FROM restaurant_cuisines rc JOIN cuisines c ON c.code = rc.cuisine_code
        WHERE rc.restaurant_id = r.id
      ), 0)::float8 AS cuisine
    FROM restaurants r
    WHERE r.id IN (${idList(ids)})`);
  return new Map(res.rows.map((r) => [r.id, { name: Number(r.name), cuisine: Number(r.cuisine) }]));
}

/**
 * The best matching orderable dishes per restaurant (same rules as the public menu: not deleted,
 * available, allergens declared, allowed for the mode, not sold out).
 */
async function matchingDishes(
  db: Db,
  ids: string[],
  q: string,
  mode: DiscoveryMode,
  at: Date,
  perRestaurant: number,
  opts: DishOptions = {},
): Promise<Map<string, SearchDish[]>> {
  const out = new Map<string, SearchDish[]>();
  if (ids.length === 0) return out;
  const score = sql`greatest(${textScore(q, sql`mi.name_da`)}, ${textScore(q, sql`mi.name_en`)})`;
  const allowed = mode === 'delivery' ? sql`mi.delivery_allowed` : sql`mi.pickup_allowed`;
  // F42: offer prices are worked out by the same code as the menu and the cart, then joined in.
  const onOffer = await itemsOnOffer(db, ids, at);
  const offerJoin = onOffer.length
    ? sql`LEFT JOIN jsonb_to_recordset(${JSON.stringify(
        onOffer.map((o) => ({ item_id: o.itemId, price_ore: o.fromPriceOre })),
      )}::jsonb) AS op(item_id uuid, price_ore int) ON op.item_id = mi.id`
    : sql``;
  const offerPrice = onOffer.length ? sql`op.price_ore` : sql`null::int`;
  const fromPrice = sql`coalesce(${offerPrice}, (SELECT min(v.price_ore) FROM item_variants v WHERE v.item_id = mi.id), mi.base_price_ore)`;
  const range = [
    opts.minPriceOre !== undefined ? sql`AND ${fromPrice} >= ${opts.minPriceOre}` : sql``,
    opts.maxPriceOre !== undefined ? sql`AND ${fromPrice} <= ${opts.maxPriceOre}` : sql``,
  ];
  // Relevance keeps today's order; a price sort shows each restaurant's cheapest (or dearest)
  // matching dishes. Ties: relevance, name, id.
  const order =
    opts.sort === 'price_asc'
      ? sql`${fromPrice} ASC, ${score} DESC, mi.name_da, mi.id`
      : opts.sort === 'price_desc'
        ? sql`${fromPrice} DESC, ${score} DESC, mi.name_da, mi.id`
        : sql`${score} DESC, mi.sort, mi.id`;
  const res = await db.execute<{
    id: string;
    restaurant_id: string;
    name_da: string;
    name_en: string | null;
    base_price_ore: number;
    from_price_ore: number;
    on_offer: boolean;
    has_sizes: boolean;
    score: number;
  }>(sql`
    SELECT id, restaurant_id, name_da, name_en, base_price_ore, from_price_ore, on_offer, has_sizes, score FROM (
      SELECT mi.id, mi.restaurant_id, mi.name_da, mi.name_en, mi.base_price_ore,
        ${fromPrice} AS from_price_ore,
        ${offerPrice} IS NOT NULL AS on_offer,
        (SELECT count(*) > 1 FROM item_variants v WHERE v.item_id = mi.id) AS has_sizes,
        ${score}::float8 AS score,
        row_number() OVER (PARTITION BY mi.restaurant_id ORDER BY ${order}) AS rn
      FROM menu_items mi JOIN menu_categories mc ON mc.id = mi.category_id ${offerJoin}
      WHERE mi.restaurant_id IN (${idList(ids)})
        AND mi.deleted_at IS NULL AND mc.deleted_at IS NULL
        AND mi.is_available AND mi.allergens_declared_at IS NOT NULL AND ${allowed}
        AND (mi.sold_out_until IS NULL OR mi.sold_out_until <= ${at.toISOString()}::timestamptz)
        AND ${score} >= ${SEARCH_SIMILARITY}
        ${range[0]} ${range[1]}
    ) x WHERE rn <= ${perRestaurant}
    ORDER BY restaurant_id, rn`);
  for (const r of res.rows) {
    const dish: SearchDish = {
      id: r.id,
      restaurantId: r.restaurant_id,
      nameDa: r.name_da,
      nameEn: r.name_en,
      basePriceOre: Number(r.base_price_ore),
      fromPriceOre: Number(r.from_price_ore),
      onOffer: r.on_offer,
      hasSizes: r.has_sizes,
      score: Number(r.score),
    };
    out.set(r.restaurant_id, [...(out.get(r.restaurant_id) ?? []), dish]);
  }
  return out;
}

// ---------- ETA and ordering ----------

const roundUp = (minutes: number) =>
  Math.max(ETA_STEP_MIN, Math.ceil(minutes / ETA_STEP_MIN) * ETA_STEP_MIN);

/**
 * F11 §3: delivery = prep + zone extra + straight-line distance at 15 km/h; pickup = prep.
 * Shown as [eta, eta + 10], rounded up to 5 minutes.
 */
export function estimateEta(
  mode: DiscoveryMode,
  prepMinutes: number,
  distanceM: number,
  extraMinutes = 0,
  speedKmh: number = DELIVERY_SPEED_KMH,
): { etaMin: number; etaMax: number } {
  const travel = mode === 'delivery' ? distanceM / ((speedKmh * 1000) / 60) : 0;
  const etaMin = roundUp(prepMinutes + (mode === 'delivery' ? extraMinutes : 0) + travel);
  return { etaMin, etaMax: etaMin + ETA_RANGE_MIN };
}

const accepting = (c: DiscoveryCard) => c.service?.acceptingOrders === true;

/**
 * Ranking (public, P2B art. 5): restaurants taking orders now first; closed ones after, soonest
 * opening first. Within a group: `recommended` = ETA, then distance; `distance`; `eta`;
 * `delivery_fee` = fee, then ETA. Ties: name. No paid placement.
 */
export function compareCards(sort: DiscoverySort) {
  const by = (a: DiscoveryCard, b: DiscoveryCard): number => {
    switch (sort) {
      case 'distance':
        return a.distanceM - b.distanceM;
      case 'delivery_fee':
        return (a.zone?.deliveryFeeOre ?? 0) - (b.zone?.deliveryFeeOre ?? 0) || a.etaMin - b.etaMin;
      case 'eta':
      case 'recommended':
        return a.etaMin - b.etaMin || a.distanceM - b.distanceM;
      case 'rating':
        // F26: visible rating first (hidden ones last), then more reviews, then ETA, distance.
        return (
          (b.rating?.average ?? -1) - (a.rating?.average ?? -1) ||
          (b.rating?.count ?? 0) - (a.rating?.count ?? 0) ||
          a.etaMin - b.etaMin ||
          a.distanceM - b.distanceM
        );
    }
  };
  return (a: DiscoveryCard, b: DiscoveryCard) => {
    const open = Number(accepting(b)) - Number(accepting(a));
    if (open !== 0) return open;
    if (!accepting(a)) {
      // Closed: soonest opening first; no known opening last.
      const next = (c: DiscoveryCard) => c.service?.nextOpenAt?.getTime() ?? Infinity;
      if (next(a) !== next(b)) return next(a) < next(b) ? -1 : 1;
    }
    return (
      by(a, b) ||
      a.restaurant.name.localeCompare(b.restaurant.name, 'da') ||
      (a.restaurant.id < b.restaurant.id ? -1 : a.restaurant.id > b.restaurant.id ? 1 : 0)
    );
  };
}

/**
 * F26 search order: open restaurants first (as always). `relevance`: score, then ETA/distance.
 * `price_asc` / `price_desc`: by the restaurant's best shown dish price (lowest / highest);
 * restaurants matched without a dish come after. Ties: relevance, name, id.
 */
export function compareSearch(
  sort: SearchSort,
  relevance: Map<string, number>,
  dishes: Map<string, SearchDish[]>,
) {
  const byRelevance = compareCards('recommended');
  const rel = (a: DiscoveryCard, b: DiscoveryCard) => {
    const d = (relevance.get(b.restaurant.id) ?? 0) - (relevance.get(a.restaurant.id) ?? 0);
    return Math.abs(d) > 1e-9 ? d : 0;
  };
  const best = (c: DiscoveryCard) => {
    const prices = (dishes.get(c.restaurant.id) ?? []).map((d) => d.fromPriceOre);
    if (!prices.length) return null;
    return sort === 'price_desc' ? Math.max(...prices) : Math.min(...prices);
  };
  return (a: DiscoveryCard, b: DiscoveryCard) => {
    const open = Number(accepting(b)) - Number(accepting(a));
    if (open !== 0) return open;
    if (sort !== 'relevance') {
      const pa = best(a);
      const pb = best(b);
      if (pa === null || pb === null) {
        if (pa !== pb) return pa === null ? 1 : -1;
      } else if (pa !== pb) {
        return sort === 'price_asc' ? pa - pb : pb - pa;
      }
      return (
        rel(a, b) ||
        a.restaurant.name.localeCompare(b.restaurant.name, 'da') ||
        (a.restaurant.id < b.restaurant.id ? -1 : a.restaurant.id > b.restaurant.id ? 1 : 0)
      );
    }
    return rel(a, b) || byRelevance(a, b);
  };
}

export function createDiscoveryService({ db }: { db: Db }) {
  async function candidates(point: GeoPoint, mode: DiscoveryMode, at: Date) {
    const [delivery, pickup] = await Promise.all([
      deliveryCandidates(db, point, at),
      pickupCandidates(db, point, at),
    ]);
    const deliveryIds = new Set(delivery.map((c) => c.restaurant.id));
    const pickupIds = new Set(pickup.map((c) => c.restaurant.id));
    return { base: mode === 'delivery' ? delivery : pickup, deliveryIds, pickupIds };
  }

  /** Status, ETA and cuisines for candidates (images are added for the returned page only). */
  async function cards(
    list: Candidate[],
    mode: DiscoveryMode,
    at: Date,
    modes: { deliveryIds: Set<string>; pickupIds: Set<string> },
  ): Promise<DiscoveryCard[]> {
    const ids = list.map((c) => c.restaurant.id);
    const [hours, tags, speed] = await Promise.all([
      hoursFor(db, ids, at),
      cuisinesFor(db, ids),
      getSetting(db, 'discovery.delivery_speed_kmh'),
    ]);
    return list.map((c) => {
      const r = c.restaurant;
      const h = hours.get(r.id)!;
      const status = computeStatus(
        {
          ...r,
          // Delivery counts only where it reaches this customer.
          deliveryEnabled: modes.deliveryIds.has(r.id),
          pickupEnabled: r.pickupEnabled,
        },
        h.weekly,
        h.specials,
        at,
      );
      return {
        restaurant: r,
        distanceM: Math.round(c.distanceM),
        mode,
        zone: c.zone,
        service: status[mode],
        status,
        ...estimateEta(mode, r.currentPrepMinutes, c.distanceM, c.zone?.extraMinutes, speed),
        modes: { delivery: modes.deliveryIds.has(r.id), pickup: modes.pickupIds.has(r.id) },
        cuisines: tags.get(r.id) ?? [],
        logo: null,
        cover: null,
      };
    });
  }

  async function withImages(list: DiscoveryCard[], at: Date) {
    const ids = list.map((c) => c.restaurant.id);
    const [logos, covers, ratings, offered] = await Promise.all([
      attachedMedia(db, 'restaurant_logo', ids),
      attachedMedia(db, 'restaurant_cover', ids),
      ratingsFor(db, ids),
      itemsOnOffer(db, ids, at),
    ]);
    return list.map((c) => ({
      ...c,
      logo: logos.get(c.restaurant.id) ?? null,
      cover: covers.get(c.restaurant.id) ?? null,
      rating: c.rating !== undefined ? c.rating : (ratings.get(c.restaurant.id) ?? null),
      onOffer: offered.some((o) => o.restaurantId === c.restaurant.id),
    }));
  }

  /** Restaurant ids whose name, cuisine or an orderable dish matches the query. */
  async function textMatches(
    ids: string[],
    q: string,
    mode: DiscoveryMode,
    at: Date,
    opts: DishOptions = {},
  ) {
    const [scores, dishes] = await Promise.all([
      restaurantScores(db, ids, q),
      matchingDishes(db, ids, q, mode, at, SEARCH_DISHES_PER_RESTAURANT, opts),
    ]);
    const relevance = new Map<string, number>();
    for (const id of ids) {
      const s = scores.get(id) ?? { name: 0, cuisine: 0 };
      const dish = dishes.get(id)?.[0]?.score ?? 0;
      const matched: string[] = [];
      if (s.name >= SEARCH_SIMILARITY) matched.push('name');
      if (s.cuisine >= SEARCH_SIMILARITY) matched.push('cuisine');
      if (dish > 0) matched.push('dish');
      // A name match outranks a cuisine match, which outranks a dish match of the same score.
      if (matched.length > 0) relevance.set(id, Math.max(s.name, s.cuisine * 0.9, dish * 0.8));
    }
    return { relevance, dishes, matchedOn: scores };
  }

  return {
    async list(query: DiscoveryQuery, at = new Date()) {
      const serviceArea = query.postcode ? await serviceAreaFor(db, query.postcode) : null;
      if (serviceArea && !serviceArea.available) {
        return { items: [], total: 0, nextOffset: null, suggestPickup: false, serviceArea };
      }
      const point = { lat: query.lat, lng: query.lng };
      const { base, deliveryIds, pickupIds } = await candidates(point, query.mode, at);
      let list = base;
      if (query.q) {
        const { relevance } = await textMatches(
          list.map((c) => c.restaurant.id),
          query.q,
          query.mode,
          at,
        );
        list = list.filter((c) => relevance.has(c.restaurant.id));
      }
      if (query.mode === 'delivery') {
        if (query.freeDelivery) list = list.filter((c) => c.zone?.deliveryFeeOre === 0);
        if (query.maxMinOrder !== undefined) {
          list = list.filter((c) => (c.zone?.minOrderOre ?? 0) <= query.maxMinOrder!);
        }
      }
      let all = await cards(list, query.mode, at, { deliveryIds, pickupIds });
      if (query.cuisine?.length) {
        const wanted = new Set(query.cuisine);
        all = all.filter((c) => c.cuisines.some((t) => wanted.has(t.code)));
      }
      if (query.openNow) all = all.filter(accepting);
      if (query.minRating !== undefined || query.sort === 'rating') {
        // F26: ratings for every candidate (one indexed read), before ranking and paging.
        const ratings = await ratingsFor(
          db,
          all.map((c) => c.restaurant.id),
        );
        all = all.map((c) => ({ ...c, rating: ratings.get(c.restaurant.id) ?? null }));
        if (query.minRating !== undefined) {
          all = all.filter((c) => c.rating && c.rating.average >= query.minRating!);
        }
      }
      all.sort(compareCards(query.sort));
      const offset = query.cursor ?? 0;
      const page = await withImages(all.slice(offset, offset + DISCOVERY_PAGE_SIZE), at);
      const nextOffset = offset + DISCOVERY_PAGE_SIZE;
      return {
        items: page,
        total: all.length,
        nextOffset: nextOffset < all.length ? nextOffset : null,
        // Nothing delivers here, but there is pickup nearby (F11 §9).
        suggestPickup: query.mode === 'delivery' && base.length === 0 && pickupIds.size > 0,
        serviceArea,
      };
    },

    /** Restaurants matching by name, cuisine or dish, with up to 3 matching dishes each. */
    async search(query: SearchQuery, at = new Date()) {
      const serviceArea = query.postcode ? await serviceAreaFor(db, query.postcode) : null;
      if (serviceArea && !serviceArea.available) return { items: [], total: 0, serviceArea };
      const point = { lat: query.lat, lng: query.lng };
      const { base, deliveryIds, pickupIds } = await candidates(point, query.mode, at);
      const priced = query.minPriceOre !== undefined || query.maxPriceOre !== undefined;
      const { relevance, dishes, matchedOn } = await textMatches(
        base.map((c) => c.restaurant.id),
        query.q,
        query.mode,
        at,
        { minPriceOre: query.minPriceOre, maxPriceOre: query.maxPriceOre, sort: query.sort },
      );
      // F26: with a price range, a restaurant needs a matching dish in the range.
      const matched = base.filter(
        (c) => relevance.has(c.restaurant.id) && (!priced || dishes.has(c.restaurant.id)),
      );
      const list = await cards(matched, query.mode, at, { deliveryIds, pickupIds });
      list.sort(compareSearch(query.sort, relevance, dishes));
      const page = await withImages(list.slice(0, SEARCH_LIMIT), at);
      return {
        items: page.map((card) => {
          const s = matchedOn.get(card.restaurant.id) ?? { name: 0, cuisine: 0 };
          const d = dishes.get(card.restaurant.id) ?? [];
          return {
            card,
            matchedOn: [
              ...(s.name >= SEARCH_SIMILARITY ? ['name' as const] : []),
              ...(s.cuisine >= SEARCH_SIMILARITY ? ['cuisine' as const] : []),
              ...(d.length > 0 ? ['dish' as const] : []),
            ],
            dishes: d,
          };
        }),
        total: list.length,
        serviceArea,
      };
    },

    /** Restaurant page with a customer point: can it deliver here, at what fee, and when? */
    async eligibility(restaurant: Restaurant, point: GeoPoint) {
      const distanceM = restaurant.location
        ? Math.round(distanceMeters(restaurant.location, point))
        : null;
      const zone = restaurant.deliveryEnabled ? await matchZone(db, restaurant.id, point) : null;
      const speed = await getSetting(db, 'discovery.delivery_speed_kmh');
      return {
        delivery: {
          ok: zone !== null,
          reason: !restaurant.deliveryEnabled
            ? ('DELIVERY_DISABLED' as const)
            : zone
              ? null
              : ('OUT_OF_AREA' as const),
          zone,
          ...(zone
            ? estimateEta(
                'delivery',
                restaurant.currentPrepMinutes,
                distanceM ?? 0,
                zone.extraMinutes,
                speed,
              )
            : { etaMin: null, etaMax: null }),
        },
        pickup: {
          ok: restaurant.pickupEnabled,
          reason: restaurant.pickupEnabled ? null : ('PICKUP_DISABLED' as const),
          distanceM,
          ...(restaurant.pickupEnabled
            ? estimateEta('pickup', restaurant.currentPrepMinutes, 0)
            : { etaMin: null, etaMax: null }),
        },
      };
    },
  };
}

export type DiscoveryService = ReturnType<typeof createDiscoveryService>;
export type Eligibility = Awaited<ReturnType<DiscoveryService['eligibility']>>;
export type SearchResult = Awaited<ReturnType<DiscoveryService['search']>>;

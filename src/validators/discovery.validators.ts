import { z } from 'zod';
import { SEARCH_QUERY } from '../config/discovery.js';
import { ALLERGEN_CODES, DIETARY_LABELS, MAX_PRICE_ORE } from '../config/menu.js';
import { ZONE_MIN_ORDER_MAX_ORE } from '../config/zones.js';
import { DENMARK_BOUNDS } from '../utils/geo.js';

export const DISCOVERY_MODES = ['delivery', 'pickup'] as const;
export type DiscoveryMode = (typeof DISCOVERY_MODES)[number];
export const DISCOVERY_SORTS = [
  'recommended',
  'distance',
  'eta',
  'delivery_fee',
  'rating',
] as const;
export type DiscoverySort = (typeof DISCOVERY_SORTS)[number];

const point = {
  lat: z.coerce.number().min(DENMARK_BOUNDS.minLat).max(DENMARK_BOUNDS.maxLat),
  lng: z.coerce.number().min(DENMARK_BOUNDS.minLng).max(DENMARK_BOUNDS.maxLng),
};
const mode = z.enum(DISCOVERY_MODES).default('delivery');
/** The address's postcode: outside the service areas the list is empty (F21). */
const postcode = z
  .string()
  .regex(/^\d{4}$/)
  .optional();
const q = z
  .string()
  .trim()
  .transform((s) => s.replace(/\s+/g, ' '))
  .pipe(z.string().min(SEARCH_QUERY.min).max(SEARCH_QUERY.max));

/** Opaque page cursor: base64url of `{"o": offset}`. */
const cursor = z
  .string()
  .max(64)
  .transform((s, ctx) => {
    try {
      const o = (JSON.parse(Buffer.from(s, 'base64url').toString('utf8')) as { o?: unknown }).o;
      if (typeof o === 'number' && Number.isInteger(o) && o >= 0 && o <= 10_000) return o;
    } catch {
      // fall through
    }
    ctx.addIssue({ code: 'custom', message: 'invalid cursor' });
    return z.NEVER;
  });
export const encodeCursor = (offset: number) =>
  Buffer.from(JSON.stringify({ o: offset })).toString('base64url');

// ---------- F26: price range, dietary and allergen lists ----------

const priceOre = z.coerce.number().int().min(0).max(MAX_PRICE_ORE);
export const priceRange = { minPriceOre: priceOre.optional(), maxPriceOre: priceOre.optional() };
const rangeOk = (v: { minPriceOre?: number; maxPriceOre?: number }) =>
  v.minPriceOre === undefined || v.maxPriceOre === undefined || v.minPriceOre <= v.maxPriceOre;
const rangeIssue = { message: 'minPriceOre must not be above maxPriceOre', path: ['minPriceOre'] };

/** A comma-separated list of known values: trimmed, lower-cased, without duplicates, not empty. */
const codeList = <T extends readonly [string, ...string[]]>(values: T) =>
  z
    .string()
    .max(300)
    .transform((s) => [
      ...new Set(
        s
          .split(',')
          .map((c) => c.trim().toLowerCase())
          .filter(Boolean),
      ),
    ])
    .pipe(z.array(z.enum(values)).min(1).max(values.length));

/** GET /restaurants/:slug/menu (F26). Unknown parameters are refused. */
export const publicMenuQuery = z
  .object({
    q: q.optional(),
    dietary: codeList(DIETARY_LABELS).optional(),
    excludeAllergens: codeList(ALLERGEN_CODES).optional(),
    ...priceRange,
  })
  .strict()
  .refine(rangeOk, rangeIssue);
export type PublicMenuQuery = z.infer<typeof publicMenuQuery>;

export const SEARCH_SORTS = ['relevance', 'price_asc', 'price_desc'] as const;
export type SearchSort = (typeof SEARCH_SORTS)[number];

export const discoveryQuery = z
  .object({
    ...point,
    mode,
    /** Cuisine codes, comma-separated: any of them matches. */
    cuisine: z
      .string()
      .max(200)
      .transform((s) =>
        s
          .split(',')
          .map((c) => c.trim().toLowerCase())
          .filter(Boolean),
      )
      .pipe(z.array(z.string().regex(/^[a-z0-9_-]{1,40}$/)).max(10))
      .optional(),
    openNow: z.stringbool().default(false),
    freeDelivery: z.stringbool().default(false),
    maxMinOrder: z.coerce.number().int().min(0).max(ZONE_MIN_ORDER_MAX_ORE).optional(),
    q: q.optional(),
    sort: z.enum(DISCOVERY_SORTS).default('recommended'),
    /** F26: only restaurants with a visible rating (≥ 5 reviews in 12 months) of at least this. */
    minRating: z.coerce.number().int().min(1).max(5).optional(),
    cursor: cursor.optional(),
    postcode,
  })
  .refine(
    (v) =>
      v.mode === 'delivery' ||
      (!v.freeDelivery && v.maxMinOrder === undefined && v.sort !== 'delivery_fee'),
    { message: 'freeDelivery, maxMinOrder and sort=delivery_fee are for mode=delivery' },
  );
export type DiscoveryQuery = z.infer<typeof discoveryQuery>;

export const searchQuery = z
  .object({
    ...point,
    mode,
    q,
    postcode,
    ...priceRange,
    sort: z.enum(SEARCH_SORTS).default('relevance'),
  })
  .refine(rangeOk, rangeIssue);
export type SearchQuery = z.infer<typeof searchQuery>;

/** GET /restaurants/:slug: an optional point adds `eligibility` (both or neither). */
export const restaurantDetailQuery = z
  .object({ lat: point.lat.optional(), lng: point.lng.optional() })
  .refine((v) => (v.lat === undefined) === (v.lng === undefined), {
    message: 'lat and lng go together',
  });
export type RestaurantDetailQuery = z.infer<typeof restaurantDetailQuery>;

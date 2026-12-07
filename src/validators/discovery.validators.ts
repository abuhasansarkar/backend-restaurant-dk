import { z } from 'zod';
import { SEARCH_QUERY } from '../config/discovery.js';
import { ZONE_MIN_ORDER_MAX_ORE } from '../config/zones.js';
import { DENMARK_BOUNDS } from '../utils/geo.js';

export const DISCOVERY_MODES = ['delivery', 'pickup'] as const;
export type DiscoveryMode = (typeof DISCOVERY_MODES)[number];
export const DISCOVERY_SORTS = ['recommended', 'distance', 'eta', 'delivery_fee'] as const;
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

export const searchQuery = z.object({ ...point, mode, q, postcode });
export type SearchQuery = z.infer<typeof searchQuery>;

/** GET /restaurants/:slug: an optional point adds `eligibility` (both or neither). */
export const restaurantDetailQuery = z
  .object({ lat: point.lat.optional(), lng: point.lng.optional() })
  .refine((v) => (v.lat === undefined) === (v.lng === undefined), {
    message: 'lat and lng go together',
  });
export type RestaurantDetailQuery = z.infer<typeof restaurantDetailQuery>;

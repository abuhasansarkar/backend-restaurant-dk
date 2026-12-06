import { z } from 'zod';
import {
  MAX_INPUT_VERTICES,
  ZONE_EXTRA_MINUTES_MAX,
  ZONE_FEE_MAX_ORE,
  ZONE_MIN_ORDER_MAX_ORE,
  ZONE_PRIORITY_MAX,
  ZONE_RADIUS_M,
} from '../config/zones.js';
import { DENMARK_BOUNDS } from '../utils/geo.js';

/**
 * Polygon positions may reach a little past the land bounds (zones along the coast and over the
 * water). GeoJSON order is [lng, lat] (RFC 7946 §3.1.1).
 */
const MARGIN_DEG = 0.3;
export const ZONE_BBOX = {
  minLng: DENMARK_BOUNDS.minLng - MARGIN_DEG,
  maxLng: DENMARK_BOUNDS.maxLng + MARGIN_DEG,
  minLat: DENMARK_BOUNDS.minLat - MARGIN_DEG,
  maxLat: DENMARK_BOUNDS.maxLat + MARGIN_DEG,
} as const;

const position = z
  .tuple([z.number().finite(), z.number().finite()])
  .rest(z.number().finite()) // an optional altitude is allowed and ignored
  .refine(
    ([lng, lat]) =>
      lng >= ZONE_BBOX.minLng &&
      lng <= ZONE_BBOX.maxLng &&
      lat >= ZONE_BBOX.minLat &&
      lat <= ZONE_BBOX.maxLat,
    'position outside Denmark (GeoJSON order is [lng, lat])',
  );

const ring = z
  .array(position)
  .min(4, 'a ring needs at least 4 positions')
  .refine((r) => {
    const [a, b] = [r[0]!, r[r.length - 1]!];
    return a[0] === b[0] && a[1] === b[1];
  }, 'a ring must be closed (first position = last position)');

const polygonCoords = z.array(ring).min(1);

const polygon = z.object({ type: z.literal('Polygon'), coordinates: polygonCoords });
const multiPolygon = z.object({
  type: z.literal('MultiPolygon'),
  coordinates: z.array(polygonCoords).min(1),
});
const geometry = z.discriminatedUnion('type', [polygon, multiPolygon]);

const countVertices = (g: z.infer<typeof geometry>) =>
  (g.type === 'Polygon' ? [g.coordinates] : g.coordinates).flat().reduce((n, r) => n + r.length, 0);

/** Polygon or MultiPolygon, bare or wrapped in a Feature (what map drawing tools export). */
export const zoneGeometry = z
  .union([
    geometry,
    z.object({ type: z.literal('Feature'), geometry }).transform((f) => f.geometry),
  ])
  .refine((g) => countVertices(g) <= MAX_INPUT_VERTICES, {
    message: `at most ${MAX_INPUT_VERTICES} positions`,
  })
  .transform((g) => ({ type: g.type, coordinates: g.coordinates }) as ZoneGeometry);

export type ZoneGeometry =
  | { type: 'Polygon'; coordinates: number[][][] }
  | { type: 'MultiPolygon'; coordinates: number[][][][] };

const name = z.string().trim().min(1).max(60);
const fee = z.number().int().min(0).max(ZONE_FEE_MAX_ORE);
const minOrder = z.number().int().min(0).max(ZONE_MIN_ORDER_MAX_ORE);
const extraMinutes = z.number().int().min(0).max(ZONE_EXTRA_MINUTES_MAX);
const priority = z.number().int().min(0).max(ZONE_PRIORITY_MAX);
const radiusM = z.number().int().min(ZONE_RADIUS_M.min).max(ZONE_RADIUS_M.max);

export const zoneParams = z.object({ zoneId: z.uuid() });

const common = {
  name,
  deliveryFeeOre: fee,
  minOrderOre: minOrder.default(0),
  extraMinutes: extraMinutes.default(0),
  /** Overlaps: the lowest number wins. Defaults to the number of existing zones (= last). */
  priority: priority.optional(),
  active: z.boolean().default(true),
};

export const createZoneBody = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('radius'), radiusM, ...common }).strict(),
  z.object({ kind: z.literal('polygon'), geojson: zoneGeometry, ...common }).strict(),
]);
export type CreateZoneBody = z.infer<typeof createZoneBody>;

export const updateZoneBody = z
  .object({
    name,
    deliveryFeeOre: fee,
    minOrderOre: minOrder,
    extraMinutes,
    priority,
    radiusM,
    geojson: zoneGeometry,
  })
  .partial()
  .strict()
  .refine((b) => Object.keys(b).length > 0, 'nothing to update')
  .refine(
    (b) => !(b.radiusM !== undefined && b.geojson !== undefined),
    'radiusM or geojson, not both',
  );
export type UpdateZoneBody = z.infer<typeof updateZoneBody>;

export const testPointBody = z
  .object({
    lat: z.number().min(DENMARK_BOUNDS.minLat).max(DENMARK_BOUNDS.maxLat),
    lng: z.number().min(DENMARK_BOUNDS.minLng).max(DENMARK_BOUNDS.maxLng),
  })
  .strict();
export type TestPointBody = z.infer<typeof testPointBody>;

/** Public quote: GET /restaurants/:slug/delivery?lat&lng */
export const deliveryQuoteQuery = z.object({
  lat: z.coerce.number().min(DENMARK_BOUNDS.minLat).max(DENMARK_BOUNDS.maxLat),
  lng: z.coerce.number().min(DENMARK_BOUNDS.minLng).max(DENMARK_BOUNDS.maxLng),
});

/** Delivery zones (F10). */

export const MAX_ZONES_PER_RESTAURANT = 10;
export const ZONE_RADIUS_M = { min: 300, max: 15_000 } as const;
/** Stored polygons are simplified to at most this many vertices (F10 §3). */
export const MAX_ZONE_VERTICES = 500;
/** Larger drawings are refused outright (before simplification). */
export const MAX_INPUT_VERTICES = 5_000;
/** Sanity limit against accidental huge polygons. */
export const MAX_ZONE_AREA_KM2 = 1_500;
/** A polygon must contain the restaurant or come within this distance of it (F10 §6). */
export const MAX_ZONE_DISTANCE_M = 20_000;

export const ZONE_FEE_MAX_ORE = 20_000;
export const ZONE_MIN_ORDER_MAX_ORE = 100_000;
export const ZONE_EXTRA_MINUTES_MAX = 90;
export const ZONE_PRIORITY_MAX = 100;

/** Circle approximation of radius zones: segments per quarter circle (64 points in total). */
export const RADIUS_QUAD_SEGMENTS = 16;

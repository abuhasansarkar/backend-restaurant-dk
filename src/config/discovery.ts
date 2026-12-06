/** Restaurant discovery (F11). Ranking parameters are public (EU P2B Regulation 2019/1150 art. 5). */

/** Pickup mode lists restaurants with pickup within this distance of the customer. */
export const PICKUP_BROWSE_RADIUS_M = 8_000;
/** Delivery ETA travel part: straight-line distance at this average speed (bike / city car). */
export const DELIVERY_SPEED_KMH = 15;
/** ETAs are shown as [eta, eta + range], rounded up to the step. */
export const ETA_RANGE_MIN = 10;
export const ETA_STEP_MIN = 5;

export const DISCOVERY_PAGE_SIZE = 20;
export const SEARCH_LIMIT = 20;
export const SEARCH_DISHES_PER_RESTAURANT = 3;
export const SEARCH_QUERY = { min: 2, max: 60 } as const;
/**
 * A text matches when it contains the query, or its best word similarity (pg_trgm) reaches this
 * ("pizzaria" finds "Pizzeria": 0.5).
 */
export const SEARCH_SIMILARITY = 0.45;

/** Public list and search: per IP. */
export const DISCOVERY_RATE_LIMIT = { points: 60, durationSeconds: 60 } as const;

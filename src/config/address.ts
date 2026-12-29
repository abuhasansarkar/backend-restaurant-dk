/** Addresses & geocoding (F09). */

export const AUTOCOMPLETE_MIN_CHARS = 3;
export const AUTOCOMPLETE_MAX_CHARS = 100;
export const AUTOCOMPLETE_MAX_RESULTS = 8;
/** Autocomplete is the chattiest public endpoint: 30 requests per minute per IP. */
export const AUTOCOMPLETE_RATE_PER_MIN = 30;
export const LOOKUP_RATE_PER_MIN = 60;

/** Provider answers cached in Redis (query → results, id → address). */
export const ADDRESS_CACHE_TTL_S = 24 * 60 * 60;
/** The middle of a postcode hardly moves, and finding it takes several provider calls. */
export const POSTCODE_AREA_CACHE_TTL_S = 30 * 24 * 60 * 60;

/** Reverse geocoding only accepts an address this close to the position. */
export const REVERSE_MAX_DISTANCE_M = 100;
/** A GPS fix less precise than this must be confirmed by typing (F09 §9). */
export const GPS_ACCURACY_LIMIT_M = 100;

export const MAX_SAVED_ADDRESSES = 10;
export const ADDRESS_LABEL_MAX = 40;
export const ADDRESS_INSTRUCTIONS_MAX = 300;

/** Provider HTTP calls. */
export const ADDRESS_HTTP_TIMEOUT_MS = 3000;
/** Circuit breaker (F09 §7): after 5 failures in 30 s, use the fallback for 60 s. */
export const ADDRESS_BREAKER = { failures: 5, windowMs: 30_000, openMs: 60_000 } as const;

/** The postcode table is refreshed from the provider at most this often (F09 §3: monthly). */
export const POSTCODE_SYNC_INTERVAL_MS = 30 * 24 * 60 * 60 * 1000;

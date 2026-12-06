/** F06 settings. */

/** A manual pin may be at most this far from the geocoded address point (F06 §3). */
export const PIN_MAX_DISTANCE_M = 200;
export const MAX_CUISINES = 3;
export const SPECIAL_HOURS_MAX_DAYS_AHEAD = 366;
/** The public profile shows special hours this far ahead. */
export const PUBLIC_SPECIAL_HOURS_DAYS = 30;
export const PAUSE_MINUTES = { min: 5, max: 720 } as const;
export const PREP_MINUTES = { min: 5, max: 120 } as const;
/** Pause takes effect publicly within this many seconds (F06 §11): public cache max-age. */
export const PUBLIC_PROFILE_MAX_AGE_S = 5;

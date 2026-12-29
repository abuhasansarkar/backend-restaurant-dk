/** POS terminal integration (F24). */

/** Heuristic match: a terminal payment within ± this many minutes of when staff recorded it. */
export const MATCH_WINDOW_MINUTES = 10;
/** Suggestions for the manual queue: payments with the right open amount within ± this window. */
export const SUGGESTION_WINDOW_MINUTES = 180;
export const SUGGESTIONS_MAX = 3;

/** The import job runs this often per connected merchant (cursor-based, plan §7). */
export const IMPORT_INTERVAL_MINUTES = 10;
/** Each import re-reads this much before the cursor (late transactions); duplicates are ignored. */
export const IMPORT_OVERLAP_MINUTES = 30;
/** A first import (no cursor yet) starts this far back. */
export const IMPORT_FIRST_DAYS = 2;

export const TERMINAL_TX_PAGE_SIZE = 50;

/** Webhooks: requests per minute per IP and provider (vendors retry; generous on purpose). */
export const WEBHOOK_RATE_LIMIT = { points: 600, durationSeconds: 60 } as const;

export const MATCH_TYPES = ['exact', 'heuristic', 'manual'] as const;
export type MatchType = (typeof MATCH_TYPES)[number];

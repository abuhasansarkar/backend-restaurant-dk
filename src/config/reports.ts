/** Merchant reports (F20). */

/**
 * Business day cut-off: minutes after Copenhagen midnight. Orders placed before 04:00 count to
 * the previous day, so a late-night shift stays in one day (F20 §3).
 */
export const DAY_CUTOFF_MINUTES = 4 * 60;
/** Longest range of one report or export. */
export const REPORT_MAX_DAYS = 366;
/** The orders CSV is streamed; above this many rows narrow the range (F20 §6). */
export const CSV_MAX_ROWS = 50_000;
export const CSV_PAGE_ROWS = 2_000;
export const TOP_ITEMS_DEFAULT = 10;
export const TOP_ITEMS_MAX = 100;
/** The cancellations report lists the newest cancelled orders up to this many. */
export const CANCELLATION_LIST_MAX = 50;
/** Statements: how many closed months the list goes back. */
export const STATEMENT_LIST_MONTHS = 24;

export const REPORT_GROUPINGS = ['day', 'week', 'month'] as const;
export type ReportGrouping = (typeof REPORT_GROUPINGS)[number];

/** Order outcomes shown apart from sales. */
export const LOST_STATUSES = [
  'rejected',
  'expired',
  'cancelled_by_customer',
  'cancelled_by_restaurant',
  'cancelled_by_admin',
] as const;

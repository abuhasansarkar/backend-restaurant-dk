/** Payments: pay on delivery / at pickup, refunds and cash reconciliation (F17). */

/** How money changes hands at the door or the counter (D3). `prepaid` = nothing to collect. */
export const COLLECTION_KINDS = ['cash', 'terminal'] as const;
/** Stored on the payment: one method, or `mixed` for a split (part cash, part card). */
export const PAYMENT_COLLECTION_METHODS = ['cash', 'terminal', 'prepaid', 'mixed'] as const;
/** A split payment has at most this many parts. */
export const MAX_COLLECTION_PARTS = 4;
export const MAX_AMOUNT_ORE = 10_000_000;

/** Positive differences (customer gave more) are tips, not a review case. */
export const TIPS_ALLOWED = true;
/** Danish cash is rounded to 50 øre: cash differences within this are not flagged. */
export const CASH_ROUNDING_TOLERANCE_ORE = 25;

/** A shift the driver forgot to end is ended by the worker after this long (flagged `auto`). */
export const SHIFT_AUTO_END_HOURS = 14;
/** The payment summary covers at most this many days. */
export const SUMMARY_MAX_DAYS = 31;

export const REFUND_REASON_MIN = 3;
export const REFUND_REASON_MAX = 300;

export const PAYMENT_EVENTS = {
  paid: 'payment.paid',
  uncollected: 'payment.uncollected',
  refundRecorded: 'refund.recorded',
} as const;

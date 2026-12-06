/** Order lifecycle (F14). */

/** Unaccepted orders: SMS to owner and managers after this long (F14 §3). */
export const ACK_ESCALATION_MINUTES = 3;
/** D9: unaccepted orders expire after this long (and the customer is told). */
export const AUTO_EXPIRE_MINUTES = 8;
/** Scheduled orders become active (alarm) at scheduled_for − prep − this. */
export const SCHEDULED_ALARM_LEAD_MINUTES = 10;
/** How often the worker releases, escalates and expires orders. */
export const LIFECYCLE_SWEEP_MS = 15_000;

export const PREP_MINUTES = { min: 5, max: 120 } as const;

export const REJECT_REASONS = [
  'too_busy',
  'item_unavailable',
  'closing',
  'outside_area',
  'other',
] as const;
export type RejectReason = (typeof REJECT_REASONS)[number];

export const RESTAURANT_CANCEL_REASONS = [
  'item_unavailable',
  'kitchen_problem',
  'customer_request',
  'other',
] as const;

export const ORDER_NOTE_MAX = 300;

/** Active and scheduled lists are short and complete; finished orders are paged. */
export const ACTIVE_ORDERS_LIMIT = 200;
export const ORDER_HISTORY_PAGE_SIZE = 50;

/** Sockets: joined restaurant rooms are re-checked this often (membership changes, F03). */
export const ROOM_RECHECK_MS = 60_000;

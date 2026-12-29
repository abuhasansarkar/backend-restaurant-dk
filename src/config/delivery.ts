/** Delivery operations (F16). */

export const ASSIGNMENT_STATUSES = [
  'assigned',
  'accepted',
  'picked_up',
  'out_for_delivery',
  'delivered',
  'failed',
  'unassigned',
] as const;
/** The driver holds the order: at most one such assignment per order (unique index). */
export const ACTIVE_ASSIGNMENT_STATUSES = [
  'assigned',
  'accepted',
  'picked_up',
  'out_for_delivery',
] as const;
/** Re-assignment is allowed until the food leaves the shop. */
export const REASSIGNABLE_STATUSES = ['assigned', 'accepted', 'picked_up'] as const;
/** Orders that can get a driver. */
export const ASSIGNABLE_ORDER_STATUSES = ['accepted', 'preparing', 'ready'] as const;

export const FAIL_REASONS = [
  'no_answer',
  'wrong_address',
  'refused',
  'unsafe',
  /** F37: an age-restricted order whose receiver could not show valid ID. */
  'age_not_verified',
  'other',
] as const;

/**
 * F33: how the driver handed the food over. `pin`: the customer's code matched. The others are
 * the driver's reason for finishing without it; `unconfirmed`: an older app sent nothing.
 */
export const HANDOVER_REASONS = ['left_at_door', 'handed_to_other', 'customer_no_pin'] as const;
export const HANDOVER_METHODS = ['pin', ...HANDOVER_REASONS, 'unconfirmed'] as const;
export type HandoverMethod = (typeof HANDOVER_METHODS)[number];
export const DELIVERY_PIN_ATTEMPTS = 5;
/** These count as a no-show for the customer's COD limits (F17 §3 → F13). */
export const NO_SHOW_REASONS: readonly string[] = ['no_answer', 'refused'];

export const COLLECTION_METHODS = ['cash', 'terminal', 'prepaid'] as const;
export const MAX_COLLECTED_ORE = 10_000_000;
export const TERMINAL_REF_MAX = 64;

/** F16 §3: assigning a driver who is not on shift is a warning, not an error (MVP). */
export const REQUIRE_SHIFT_FOR_ASSIGNMENT = false;
/** Finished tasks: phone masked at once; address cut to the street after this. */
export const TASK_ADDRESS_VISIBLE_HOURS = 24;
export const TASK_HISTORY_PAGE_SIZE = 50;

export const DELIVERY_EVENTS = {
  assigned: 'delivery.assigned',
  updated: 'delivery.updated',
  unassigned: 'delivery.unassigned',
  failed: 'delivery.failed',
} as const;

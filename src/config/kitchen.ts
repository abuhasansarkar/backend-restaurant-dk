/** Kitchen display (F19). */

/** Ready tickets stay on the screen this long, then leave the queue. */
export const READY_VISIBLE_MINUTES = 10;
/** Amber when this share of the prep time has passed (red once overdue). */
export const WARN_RATIO = 0.8;
/** A ticket cancelled after acceptance stays (red) until acknowledged, at most this long. */
export const CANCELLED_VISIBLE_HOURS = 12;
/** The queue is short by nature; this is a safety cap. */
export const QUEUE_LIMIT = 200;

/** Statuses the kitchen works on. */
export const KITCHEN_ACTIVE_STATUSES = ['placed', 'accepted', 'preparing'] as const;
/** Statuses where item ticks make sense. */
export const KITCHEN_COOKING_STATUSES = ['accepted', 'preparing'] as const;
/** Cancellations that need the kitchen's acknowledgement when the order was already accepted. */
export const KITCHEN_CANCELLED_STATUSES = [
  'cancelled_by_restaurant',
  'cancelled_by_admin',
] as const;
/** What the kitchen may move an order to (the counter does handover and cancellation, F14). */
export const KITCHEN_STATUS_TARGETS = ['preparing', 'ready'] as const;

/** Outbox events of the kitchen screen; socket events go to the `kitchen:{id}` room. */
export const KITCHEN_EVENTS = {
  itemDone: 'kitchen.item_done',
  itemUndone: 'kitchen.item_undone',
  acknowledged: 'kitchen.acknowledged',
} as const;

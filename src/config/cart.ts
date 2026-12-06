/** Cart (F12). */

/** D5 default; super admins override it in app_settings (key below) without a deploy. */
export const MAX_RESTAURANTS_PER_CHECKOUT = 3;
export const MAX_RESTAURANTS_SETTING = 'checkout.max_restaurants';

export const MAX_CART_LINES = 50;
export const CART_QTY = { min: 1, max: 99 } as const;
export const LINE_NOTE_MAX = 200;
export const GROUP_NOTE_MAX = 300;
/** Carts expire after this long without a change (and are deleted by the worker). */
export const CART_TTL_DAYS = 7;
/** Scheduled orders: 15-minute slots, up to 7 days ahead. */
export const SLOT_MINUTES = 15;
export const SCHEDULE_DAYS_AHEAD = 7;

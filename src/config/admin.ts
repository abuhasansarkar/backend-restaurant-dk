/** Admin back-office (F21). */

/** An admin opened a restaurant in act-as-support mode: the owners are told (F18). */
export const SUPPORT_SESSION_STARTED = 'support_session.started';

/** Reasons for admin write actions (F21 §6). */
export const ADMIN_REASON = { min: 10, max: 500 } as const;
/** "Act as support" sessions last this long. */
export const SUPPORT_SESSION_MINUTES = 30;
/** Merchant routes accept a support session in this header. */
export const SUPPORT_SESSION_HEADER = 'x-support-session';
/** Search and list pages. */
export const ADMIN_PAGE_SIZE = 50;
export const ADMIN_SEARCH_LIMIT = 10;
export const COMPLAINT_SUBJECT_MAX = 200;
export const COMPLAINT_MESSAGE_MAX = 2000;
/** C11: customers can report a problem with an order for this many days after placing it. */
export const CUSTOMER_COMPLAINT_WINDOW_DAYS = 14;
export const CUSTOMER_COMPLAINT_MESSAGE_MIN = 10;
/** C11: reports per customer (or guest phone) per hour. */
export const CUSTOMER_COMPLAINT_RATE_LIMIT = { points: 5, durationSeconds: 3600 } as const;
/** SA02: admin invitation links work this long. */
export const ADMIN_INVITE_TTL_HOURS = 72;
export const ADMIN_INVITE_EVENTS = { invited: 'admin.invited' } as const;
/** SA02: enrol/accept attempts per IP per 15 minutes (the token is the secret). */
export const ADMIN_INVITE_RATE_LIMIT = { points: 20, durationSeconds: 900 } as const;
/** Admin API requests per admin per minute (on top of the general limit). */
export const ADMIN_RATE_LIMIT = { points: 300, durationSeconds: 60 } as const;
/** Actions that ask for a fresh TOTP code: tries per admin per 15 minutes. */
export const STEP_UP_RATE_LIMIT = { points: 10, durationSeconds: 900 } as const;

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
/** Admin API requests per admin per minute (on top of the general limit). */
export const ADMIN_RATE_LIMIT = { points: 300, durationSeconds: 60 } as const;

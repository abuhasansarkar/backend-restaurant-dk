/** Reviews & favourites (F23). */

/** A completed order can be reviewed this long after completion. */
export const REVIEW_WINDOW_DAYS = 14;
/** The customer may edit the review this long after writing it. */
export const REVIEW_EDIT_HOURS = 48;
/** The rating is shown once a restaurant has this many visible reviews (in the window below). */
export const RATING_MIN_REVIEWS = 5;
/** The rating averages visible reviews of the last 12 months. */
export const RATING_WINDOW_DAYS = 365;
export const REVIEW_COMMENT_MAX = 1000;
export const REVIEW_REPLY_MAX = 1000;
export const REVIEW_PAGE_SIZE = 20;
export const FAVORITES_MAX = 200;
/** Reports per user per hour. */
export const REPORT_RATE_LIMIT = { points: 10, durationSeconds: 3600 } as const;

export const REVIEW_EVENTS = {
  published: 'review.published',
} as const;

/** Words that hold a review for a human look (Danish and English). Matched on whole words. */
export const PROFANITY = [
  'fuck',
  'fucking',
  'shit',
  'bitch',
  'cunt',
  'asshole',
  'lort',
  'pis',
  'kraftedeme',
  'fanden',
  'luder',
  'kælling',
  'idiot',
  'idioter',
  'møgso',
  'røvhul',
] as const;

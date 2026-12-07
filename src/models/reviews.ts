import { sql } from 'drizzle-orm';
import {
  check,
  index,
  integer,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { createdAt, idColumn, updatedAt } from './columns.js';
import { restaurants } from './merchants.js';
import { restaurantOrders } from './orders.js';
import { users } from './users.js';

/** Reviews & favourites (F23). */

/**
 * pending: held by the automatic check (phone, email, link, profanity) until an admin decides;
 * published: public; reported: public, someone reported it, waiting for an admin;
 * hidden: an admin removed it from public view (with a reason).
 */
export const REVIEW_STATUSES = ['pending', 'published', 'reported', 'hidden'] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];
/** Shown publicly and counted in the rating. */
export const VISIBLE_REVIEW_STATUSES = ['published', 'reported'] as const satisfies ReviewStatus[];

export const REVIEW_FLAGS = ['phone', 'email', 'link', 'profanity'] as const;
export type ReviewFlag = (typeof REVIEW_FLAGS)[number];

export const REPORT_REASONS = ['spam', 'offensive', 'personal_data', 'fake', 'other'] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];

/**
 * One review per completed restaurant order, by its customer (verified purchase: the unique
 * `restaurant_order_id`). The restaurant may add one reply; nobody but an admin changes the status.
 */
export const reviews = pgTable(
  'reviews',
  {
    id: idColumn(),
    restaurantOrderId: uuid('restaurant_order_id')
      .notNull()
      .references(() => restaurantOrders.id, { onDelete: 'cascade' }),
    restaurantId: uuid('restaurant_id')
      .notNull()
      .references(() => restaurants.id, { onDelete: 'cascade' }),
    customerUserId: uuid('customer_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    rating: smallint('rating').notNull(),
    comment: text('comment'),
    status: text('status', { enum: REVIEW_STATUSES }).notNull(),
    /** Why the automatic check held it (empty when published at once). */
    flags: text('flags')
      .array()
      .$type<ReviewFlag[]>()
      .notNull()
      .default(sql`'{}'`),
    reply: text('reply'),
    replyBy: uuid('reply_by').references(() => users.id, { onDelete: 'set null' }),
    repliedAt: timestamp('replied_at', { withTimezone: true }),
    moderationReason: text('moderation_reason'),
    moderatedBy: uuid('moderated_by').references(() => users.id, { onDelete: 'set null' }),
    moderatedAt: timestamp('moderated_at', { withTimezone: true }),
    editedAt: timestamp('edited_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('reviews_order_uq').on(t.restaurantOrderId),
    index('reviews_restaurant_idx').on(t.restaurantId, t.createdAt.desc(), t.id.desc()),
    index('reviews_status_idx').on(t.status, t.createdAt),
    index('reviews_customer_idx').on(t.customerUserId),
    check('reviews_rating_range', sql`${t.rating} between 1 and 5`),
  ],
);

/** Reports from signed-in users (one per user and review). */
export const reviewReports = pgTable(
  'review_reports',
  {
    id: idColumn(),
    reviewId: uuid('review_id')
      .notNull()
      .references(() => reviews.id, { onDelete: 'cascade' }),
    reporterUserId: uuid('reporter_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** customer, staff (of the reviewed restaurant) or admin. */
    reporterType: text('reporter_type', { enum: ['customer', 'staff', 'admin'] }).notNull(),
    reason: text('reason', { enum: REPORT_REASONS }).notNull(),
    note: text('note'),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('review_reports_once_uq').on(t.reviewId, t.reporterUserId)],
);

/** Rating per restaurant over the last 12 months of visible reviews (refreshed on every change and hourly). */
export const restaurantRatingStats = pgTable('restaurant_rating_stats', {
  restaurantId: uuid('restaurant_id')
    .primaryKey()
    .references(() => restaurants.id, { onDelete: 'cascade' }),
  reviewCount: integer('review_count').notNull(),
  ratingSum: integer('rating_sum').notNull(),
  updatedAt: updatedAt(),
});

export const favorites = pgTable(
  'favorites',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    restaurantId: uuid('restaurant_id')
      .notNull()
      .references(() => restaurants.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.restaurantId] }),
    index('favorites_user_idx').on(t.userId, t.createdAt.desc()),
  ],
);

export type Review = typeof reviews.$inferSelect;
export type ReviewReport = typeof reviewReports.$inferSelect;

import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { createdAt, idColumn, updatedAt } from './columns.js';
import { merchants, restaurants } from './merchants.js';
import { checkouts, restaurantOrders } from './orders.js';
import { users } from './users.js';

/** Admin back-office (F21). */

export const COMPLAINT_CATEGORIES = [
  'missing_item',
  'wrong_order',
  'late',
  'quality',
  'payment',
  'driver',
  'restaurant',
  'other',
] as const;
export const COMPLAINT_STATUSES = ['open', 'in_progress', 'resolved'] as const;
export type ComplaintCategory = (typeof COMPLAINT_CATEGORIES)[number];
export type ComplaintStatus = (typeof COMPLAINT_STATUSES)[number];

/** A note on a complaint: what the customer said, what support did. */
export interface ComplaintMessage {
  at: string;
  authorUserId: string | null;
  /** customer: what the customer reported (entered by support); support: an internal note. */
  kind: 'customer' | 'support';
  text: string;
}

/** Support cases (F21 §4): opened by support from a call or email, linked to what they are about. */
export const complaints = pgTable(
  'complaints',
  {
    id: idColumn(),
    checkoutId: uuid('checkout_id').references(() => checkouts.id, { onDelete: 'set null' }),
    restaurantOrderId: uuid('restaurant_order_id').references(() => restaurantOrders.id, {
      onDelete: 'set null',
    }),
    customerUserId: uuid('customer_user_id').references(() => users.id, { onDelete: 'set null' }),
    restaurantId: uuid('restaurant_id').references(() => restaurants.id, { onDelete: 'set null' }),
    category: text('category', { enum: COMPLAINT_CATEGORIES }).notNull(),
    status: text('status', { enum: COMPLAINT_STATUSES }).notNull().default('open'),
    subject: text('subject').notNull(),
    assignedTo: uuid('assigned_to').references(() => users.id, { onDelete: 'set null' }),
    messages: jsonb('messages').$type<ComplaintMessage[]>().notNull().default([]),
    resolution: text('resolution'),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    version: integer('version').notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('complaints_status_idx').on(t.status, t.createdAt),
    index('complaints_order_idx').on(t.restaurantOrderId),
    index('complaints_restaurant_idx').on(t.restaurantId, t.createdAt),
    index('complaints_customer_idx').on(t.customerUserId),
  ],
);

/** Discovery banners (F21): shown between `starts_at` and `ends_at`, in the listed cities (all if empty). */
export const banners = pgTable(
  'banners',
  {
    id: idColumn(),
    titleDa: text('title_da').notNull(),
    titleEn: text('title_en'),
    imageUrl: text('image_url').notNull(),
    linkUrl: text('link_url'),
    startsAt: timestamp('starts_at', { withTimezone: true }).notNull(),
    endsAt: timestamp('ends_at', { withTimezone: true }),
    /** Service area names; empty = everywhere. */
    cities: text('cities')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    active: boolean('active').notNull().default(true),
    sort: integer('sort').notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('banners_active_idx').on(t.active, t.startsAt),
    check('banners_period', sql`${t.endsAt} is null or ${t.endsAt} > ${t.startsAt}`),
  ],
);

/**
 * Where the marketplace is open (F21 §3): postcodes per city. With no active area at all, every
 * postcode is open (local development, before launch).
 */
export const serviceAreas = pgTable(
  'service_areas',
  {
    id: idColumn(),
    name: text('name').notNull(),
    postcodes: text('postcodes').array().notNull(),
    active: boolean('active').notNull().default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex('service_areas_name_uq').on(sql`lower(${t.name})`)],
);

/**
 * "Act as support" (F21 §3): an admin works in one restaurant's merchant screens for 30 minutes,
 * with a reason. Every action in it is tagged with the session, and the owner is told.
 */
export const supportSessions = pgTable(
  'support_sessions',
  {
    id: idColumn(),
    adminUserId: uuid('admin_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    restaurantId: uuid('restaurant_id')
      .notNull()
      .references(() => restaurants.id, { onDelete: 'cascade' }),
    merchantId: uuid('merchant_id')
      .notNull()
      .references(() => merchants.id, { onDelete: 'cascade' }),
    reason: text('reason').notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    index('support_sessions_admin_idx').on(t.adminUserId, t.startedAt),
    index('support_sessions_restaurant_idx').on(t.restaurantId, t.startedAt),
  ],
);

export type Complaint = typeof complaints.$inferSelect;
export type Banner = typeof banners.$inferSelect;
export type ServiceArea = typeof serviceAreas.$inferSelect;
export type SupportSession = typeof supportSessions.$inferSelect;

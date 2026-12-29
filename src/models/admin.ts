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
import { citext, createdAt, idColumn, updatedAt } from './columns.js';
import { merchants, restaurants } from './merchants.js';
import { checkouts, restaurantOrders } from './orders.js';
import { ADMIN_ROLES, LOCALES, users } from './users.js';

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
/** support: opened by support from a call or email · customer: reported from the order page (C11). */
export const COMPLAINT_SOURCES = ['support', 'customer'] as const;
export type ComplaintSource = (typeof COMPLAINT_SOURCES)[number];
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
    source: text('source', { enum: COMPLAINT_SOURCES }).notNull().default('support'),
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

/**
 * F32: photos of a customer's problem report. The image itself is a private `media` row attached
 * to this one (`complaint_photo`), so removing the row lets the cleanup delete the files.
 */
export const complaintPhotos = pgTable(
  'complaint_photos',
  {
    id: idColumn(),
    complaintId: uuid('complaint_id')
      .notNull()
      .references(() => complaints.id, { onDelete: 'cascade' }),
    sort: integer('sort').notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [index('complaint_photos_complaint_idx').on(t.complaintId, t.sort)],
);

/** Discovery banners (F21): shown between `starts_at` and `ends_at`, in the listed cities (all if empty). */
export const banners = pgTable(
  'banners',
  {
    id: idColumn(),
    titleDa: text('title_da').notNull(),
    titleEn: text('title_en'),
    /** An external image; null when the banner has an uploaded one (media, `banner`). */
    imageUrl: text('image_url'),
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

/**
 * SA02: a super admin invites someone by email. The link (72 h, only its hash is stored) lets the
 * invitee enrol TOTP themselves (`totp_secret_enc` is pending until they confirm a code) and set a
 * password; the TOTP secret is never shown to the admin who invited them.
 */
export const adminInvites = pgTable(
  'admin_invites',
  {
    id: idColumn(),
    email: citext('email').notNull(),
    role: text('role', { enum: ADMIN_ROLES }).notNull(),
    firstName: text('first_name'),
    lastName: text('last_name'),
    locale: text('locale', { enum: LOCALES }).notNull().default('da'),
    tokenHash: text('token_hash'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    totpSecretEnc: text('totp_secret_enc'),
    lastSentAt: timestamp('last_sent_at', { withTimezone: true }),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }),
    acceptedUserId: uuid('accepted_user_id').references(() => users.id, { onDelete: 'set null' }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    invitedBy: uuid('invited_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('admin_invites_token_uq')
      .on(t.tokenHash)
      .where(sql`${t.tokenHash} is not null`),
    // One pending invite per email.
    uniqueIndex('admin_invites_pending_email_uq')
      .on(t.email)
      .where(sql`${t.acceptedAt} is null and ${t.revokedAt} is null`),
  ],
);

export type AdminInvite = typeof adminInvites.$inferSelect;

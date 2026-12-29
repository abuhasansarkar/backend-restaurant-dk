import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  integer,
  foreignKey,
  index,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { createdAt, geographyPoint, idColumn, updatedAt } from './columns.js';
import { users } from './users.js';

export const MERCHANT_STATUSES = ['applied', 'verified', 'rejected', 'suspended'] as const;
export const RESTAURANT_STATUSES = ['draft', 'live', 'paused', 'suspended'] as const;
/** deactivated: access stopped, roles kept for a reactivation (F15). removed: roles deleted. */
export const MEMBERSHIP_STATUSES = ['active', 'deactivated', 'removed'] as const;
/** Restaurant-level staff roles. "Owner" is a merchant-wide flag on the membership, not a role here. */
export const STAFF_ROLES = ['manager', 'cashier', 'kitchen', 'driver'] as const;

export type MerchantStatus = (typeof MERCHANT_STATUSES)[number];
export type RestaurantStatus = (typeof RESTAURANT_STATUSES)[number];
export type MembershipStatus = (typeof MEMBERSHIP_STATUSES)[number];
export type StaffRole = (typeof STAFF_ROLES)[number];

/**
 * Tenant root: the company (CVR) that bought the POS terminal.
 * Status: applied → verified | rejected; verified → suspended → verified (reinstated) (F05 §3).
 */
export const merchants = pgTable(
  'merchants',
  {
    id: idColumn(),
    legalName: text('legal_name').notNull(),
    cvr: text('cvr').notNull(),
    status: text('status', { enum: MERCHANT_STATUSES }).notNull().default('applied'),
    /** false = the applicant typed the details (own choice, or the register was down): an admin must verify them. */
    cvrVerified: boolean('cvr_verified').notNull().default(false),
    companyType: text('company_type'),
    addressStreet: text('address_street'),
    addressPostcode: text('address_postcode'),
    addressCity: text('address_city'),
    companyPhone: text('company_phone'), // E.164
    contactEmail: text('contact_email'),
    /** DAC7 (F05 §3): AES-GCM encrypted "regNo accountNo"; required before the first reporting year. */
    bankAccountEnc: text('bank_account_enc'),
    /** D7: set when the merchant has no verified terminal left; cleared when one is verified again. */
    posGraceStartedAt: timestamp('pos_grace_started_at', { withTimezone: true }),
    verifiedAt: timestamp('verified_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('merchants_cvr_uq').on(t.cvr),
    check('merchants_cvr_format', sql`${t.cvr} ~ '^[0-9]{8}$'`),
  ],
);

/**
 * A restaurant (F06). `status` is the long-lived state (draft → live; paused by D7 or after a
 * reinstatement; suspended by admins). A short "busy" pause is `pausedUntil` and does not change it.
 */
export const restaurants = pgTable(
  'restaurants',
  {
    id: idColumn(),
    merchantId: uuid('merchant_id')
      .notNull()
      .references(() => merchants.id, { onDelete: 'restrict' }),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    /** Its folder in the file storage: set at the first upload and never changed, so a new name does not split it. */
    mediaFolder: text('media_folder'),
    status: text('status', { enum: RESTAURANT_STATUSES }).notNull().default('draft'),
    descriptionDa: text('description_da'),
    descriptionEn: text('description_en'),
    phone: text('phone'), // E.164
    addressStreet: text('address_street'),
    addressPostcode: text('address_postcode'),
    addressCity: text('address_city'),
    /** The pin customers see and delivery distances use. */
    location: geographyPoint('location'),
    /** The geocoder's point for the address (F09); the pin may be at most 200 m from it. */
    geocodedLocation: geographyPoint('geocoded_location'),
    deliveryEnabled: boolean('delivery_enabled').notNull().default(true),
    pickupEnabled: boolean('pickup_enabled').notNull().default(true),
    /** Busy mode: drives ETAs (F06 §3). */
    currentPrepMinutes: integer('current_prep_minutes').notNull().default(20),
    /** Orders are accepted until closing time minus this. */
    lastOrderMinutes: integer('last_order_minutes').notNull().default(15),
    pausedUntil: timestamp('paused_until', { withTimezone: true }),
    pauseReason: text('pause_reason'),
    acceptScheduledWhenPaused: boolean('accept_scheduled_when_paused').notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check('restaurants_prep_minutes_range', sql`${t.currentPrepMinutes} between 5 and 120`),
    check('restaurants_last_order_range', sql`${t.lastOrderMinutes} between 0 and 60`),
    index('restaurants_location_gist').using('gist', t.location),
    index('restaurants_paused_until_idx')
      .on(t.pausedUntil)
      .where(sql`${t.pausedUntil} is not null`),
    uniqueIndex('restaurants_slug_uq').on(t.slug),
    uniqueIndex('restaurants_media_folder_uq').on(t.mediaFolder),
    index('restaurants_merchant_idx').on(t.merchantId),
    // Target of the composite FK that keeps staff roles inside their merchant.
    unique('restaurants_id_merchant_uq').on(t.id, t.merchantId),
  ],
);

export const merchantMemberships = pgTable(
  'merchant_memberships',
  {
    id: idColumn(),
    merchantId: uuid('merchant_id')
      .notNull()
      .references(() => merchants.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    isOwner: boolean('is_owner').notNull().default(false),
    status: text('status', { enum: MEMBERSHIP_STATUSES }).notNull().default('active'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('merchant_memberships_merchant_user_uq').on(t.merchantId, t.userId),
    // MVP rule: a person works for at most one merchant at a time.
    uniqueIndex('merchant_memberships_one_active_per_user_uq')
      .on(t.userId)
      .where(sql`${t.status} = 'active'`),
    unique('merchant_memberships_id_merchant_uq').on(t.id, t.merchantId),
  ],
);

/**
 * Which roles a member has in which restaurant. `merchant_id` is denormalised so two composite
 * foreign keys can guarantee the restaurant belongs to the membership's merchant (F03 §4).
 */
export const membershipRestaurantRoles = pgTable(
  'membership_restaurant_roles',
  {
    membershipId: uuid('membership_id').notNull(),
    merchantId: uuid('merchant_id').notNull(),
    restaurantId: uuid('restaurant_id').notNull(),
    role: text('role', { enum: STAFF_ROLES }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.membershipId, t.restaurantId, t.role] }),
    foreignKey({
      name: 'mrr_membership_same_merchant_fk',
      columns: [t.membershipId, t.merchantId],
      foreignColumns: [merchantMemberships.id, merchantMemberships.merchantId],
    }).onDelete('cascade'),
    foreignKey({
      name: 'mrr_restaurant_same_merchant_fk',
      columns: [t.restaurantId, t.merchantId],
      foreignColumns: [restaurants.id, restaurants.merchantId],
    }).onDelete('cascade'),
    index('mrr_restaurant_idx').on(t.restaurantId),
  ],
);

export type Merchant = typeof merchants.$inferSelect;
export type Restaurant = typeof restaurants.$inferSelect;
export type MerchantMembership = typeof merchantMemberships.$inferSelect;

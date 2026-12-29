import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { COUPON_FULFILMENTS, COUPON_TYPES } from '../config/coupons.js';
import { createdAt, idColumn, updatedAt } from './columns.js';
import { restaurants } from './merchants.js';
import { restaurantOrders } from './orders.js';
import { users } from './users.js';

/**
 * A restaurant's discount code (F27). It applies only to that restaurant's part of a checkout,
 * to the food subtotal (never the delivery fee). Soft-deleted, so placed orders keep their history.
 */
export const coupons = pgTable(
  'coupons',
  {
    id: idColumn(),
    restaurantId: uuid('restaurant_id')
      .notNull()
      .references(() => restaurants.id, { onDelete: 'cascade' }),
    /** F40: a loyalty reward: only this customer can use it. Null: anyone with the code. */
    customerUserId: uuid('customer_user_id').references(() => users.id, { onDelete: 'cascade' }),
    /** Upper-case; unique per restaurant among coupons that are not deleted. */
    code: text('code').notNull(),
    type: text('type', { enum: COUPON_TYPES }).notNull(),
    amountOre: integer('amount_ore'),
    percent: integer('percent'),
    /** Percent coupons: the most they take off. */
    maxDiscountOre: integer('max_discount_ore'),
    /** Food subtotal (items and options) needed before the discount. */
    minSubtotalOre: integer('min_subtotal_ore').notNull().default(0),
    validFrom: timestamp('valid_from', { withTimezone: true }),
    validUntil: timestamp('valid_until', { withTimezone: true }),
    usageLimit: integer('usage_limit'),
    perCustomerLimit: integer('per_customer_limit'),
    /** Only for a customer's first order at this restaurant. */
    firstOrderOnly: boolean('first_order_only').notNull().default(false),
    fulfilment: text('fulfilment', { enum: COUPON_FULFILMENTS }).notNull().default('any'),
    active: boolean('active').notNull().default(true),
    /** Uses by orders that are not given back (D17); changed only under the row lock. */
    usedCount: integer('used_count').notNull().default(0),
    version: integer('version').notNull().default(1),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('coupons_restaurant_code_uq')
      .on(t.restaurantId, t.code)
      .where(sql`${t.deletedAt} is null`),
    index('coupons_restaurant_idx').on(t.restaurantId, t.createdAt),
    index('coupons_customer_idx')
      .on(t.customerUserId)
      .where(sql`${t.customerUserId} is not null`),
    check('coupons_code', sql`${t.code} ~ '^[A-Z0-9-]{3,32}$'`),
    check(
      'coupons_kind',
      sql`(${t.type} = 'fixed' and ${t.amountOre} is not null and ${t.percent} is null and ${t.maxDiscountOre} is null)
        or (${t.type} = 'percent' and ${t.percent} is not null and ${t.amountOre} is null)`,
    ),
    check('coupons_amount', sql`${t.amountOre} is null or ${t.amountOre} between 1 and 100000`),
    check('coupons_percent', sql`${t.percent} is null or ${t.percent} between 1 and 100`),
    check(
      'coupons_max_discount',
      sql`${t.maxDiscountOre} is null or ${t.maxDiscountOre} between 1 and 100000`,
    ),
    check('coupons_min_subtotal', sql`${t.minSubtotalOre} between 0 and 1000000`),
    check(
      'coupons_validity',
      sql`${t.validFrom} is null or ${t.validUntil} is null or ${t.validFrom} < ${t.validUntil}`,
    ),
    check(
      'coupons_limits',
      sql`(${t.usageLimit} is null or ${t.usageLimit} >= 1) and (${t.perCustomerLimit} is null or ${t.perCustomerLimit} >= 1)`,
    ),
    check(
      'coupons_used',
      sql`${t.usedCount} >= 0 and (${t.usageLimit} is null or ${t.usedCount} <= ${t.usageLimit})`,
    ),
  ],
);

/**
 * One use of a coupon by a restaurant order. `released_at` is set when the order ends without
 * being fulfilled (D17): the use no longer counts towards the limits.
 */
export const couponRedemptions = pgTable(
  'coupon_redemptions',
  {
    id: idColumn(),
    couponId: uuid('coupon_id')
      .notNull()
      .references(() => coupons.id, { onDelete: 'restrict' }),
    restaurantId: uuid('restaurant_id')
      .notNull()
      .references(() => restaurants.id, { onDelete: 'cascade' }),
    restaurantOrderId: uuid('restaurant_order_id')
      .notNull()
      .references(() => restaurantOrders.id, { onDelete: 'cascade' }),
    /** sha256 of the verified phone that ordered (customers and guests alike); never the number. */
    customerKey: text('customer_key').notNull(),
    discountOre: integer('discount_ore').notNull(),
    releasedAt: timestamp('released_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('coupon_redemptions_order_uq').on(t.restaurantOrderId),
    index('coupon_redemptions_customer_idx')
      .on(t.couponId, t.customerKey)
      .where(sql`${t.releasedAt} is null`),
    check('coupon_redemptions_discount', sql`${t.discountOre} >= 0`),
  ],
);

export type Coupon = typeof coupons.$inferSelect;
export type CouponRedemption = typeof couponRedemptions.$inferSelect;

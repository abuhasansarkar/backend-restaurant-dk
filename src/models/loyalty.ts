import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { COUPON_TYPES } from '../config/coupons.js';
import { createdAt, updatedAt } from './columns.js';
import { coupons } from './coupons.js';
import { restaurants } from './merchants.js';
import { restaurantOrders } from './orders.js';
import { users } from './users.js';

/** F40: a restaurant's stamp card: every N completed orders earn a personal coupon it pays for. */
export const loyaltyPrograms = pgTable(
  'loyalty_programs',
  {
    restaurantId: uuid('restaurant_id')
      .primaryKey()
      .references(() => restaurants.id, { onDelete: 'cascade' }),
    active: boolean('active').notNull().default(false),
    ordersRequired: integer('orders_required').notNull(),
    /** Food subtotal after discount that an order needs to count. */
    minOrderOre: integer('min_order_ore').notNull().default(0),
    rewardType: text('reward_type', { enum: COUPON_TYPES }).notNull(),
    rewardAmountOre: integer('reward_amount_ore'),
    rewardPercent: integer('reward_percent'),
    rewardMaxOre: integer('reward_max_ore'),
    /** Days the reward coupon can be used. */
    rewardValidDays: integer('reward_valid_days').notNull().default(90),
    version: integer('version').notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check('loyalty_programs_orders', sql`${t.ordersRequired} between 2 and 50`),
    check('loyalty_programs_min_order', sql`${t.minOrderOre} between 0 and 1000000`),
    check('loyalty_programs_days', sql`${t.rewardValidDays} between 7 and 365`),
    check(
      'loyalty_programs_reward',
      sql`(${t.rewardType} = 'fixed' and ${t.rewardAmountOre} between 1 and 100000 and ${t.rewardPercent} is null and ${t.rewardMaxOre} is null)
        or (${t.rewardType} = 'percent' and ${t.rewardPercent} between 1 and 100 and ${t.rewardAmountOre} is null and (${t.rewardMaxOre} is null or ${t.rewardMaxOre} between 1 and 100000))`,
    ),
  ],
);

/** A customer's card at one restaurant; stamps restart at 0 with each reward. */
export const loyaltyCards = pgTable(
  'loyalty_cards',
  {
    restaurantId: uuid('restaurant_id')
      .notNull()
      .references(() => restaurants.id, { onDelete: 'cascade' }),
    customerUserId: uuid('customer_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    stamps: integer('stamps').notNull().default(0),
    rewardsEarned: integer('rewards_earned').notNull().default(0),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ columns: [t.restaurantId, t.customerUserId] }),
    index('loyalty_cards_customer_idx').on(t.customerUserId),
    check('loyalty_cards_stamps', sql`${t.stamps} >= 0 and ${t.rewardsEarned} >= 0`),
  ],
);

/** One stamp per order, so an order never counts twice. */
export const loyaltyStamps = pgTable(
  'loyalty_stamps',
  {
    restaurantOrderId: uuid('restaurant_order_id')
      .primaryKey()
      .references(() => restaurantOrders.id, { onDelete: 'cascade' }),
    restaurantId: uuid('restaurant_id').notNull(),
    customerUserId: uuid('customer_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** The reward this order completed the card for. */
    couponId: uuid('coupon_id').references(() => coupons.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (t) => [index('loyalty_stamps_customer_idx').on(t.customerUserId, t.restaurantId)],
);

export type LoyaltyProgram = typeof loyaltyPrograms.$inferSelect;
export type LoyaltyCard = typeof loyaltyCards.$inferSelect;

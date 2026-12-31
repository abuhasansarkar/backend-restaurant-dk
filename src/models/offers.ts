import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  pgTable,
  text,
  time,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { MAX_PRICE_ORE } from '../config/menu.js';
import { OFFER_KINDS, OFFER_MAX_DAYS, OFFER_PERCENT_MAX } from '../config/offers.js';
import { createdAt, idColumn, updatedAt } from './columns.js';
import { itemVariants, menuItems } from './menu.js';
import { restaurants } from './merchants.js';
import { users } from './users.js';

/*
 * Timed offers (F42). Like the menu (F08), every table carries restaurant_id and composite foreign
 * keys (id, restaurant_id) keep an offer and its items in one restaurant, whatever the application
 * code does. Prices are integer øre including VAT; dates and hours are Copenhagen wall-clock time.
 */

const restaurantId = () =>
  uuid('restaurant_id')
    .notNull()
    .references(() => restaurants.id, { onDelete: 'cascade' });

const maxPrice = sql.raw(String(MAX_PRICE_ORE));

export const offers = pgTable(
  'offers',
  {
    id: idColumn(),
    restaurantId: restaurantId(),
    nameDa: text('name_da').notNull(),
    nameEn: text('name_en'),
    /** percent off, amount off, or a new price per item (or size) in `offer_items`. */
    kind: text('kind', { enum: OFFER_KINDS }).notNull(),
    percent: integer('percent'),
    amountOre: integer('amount_ore'),
    /** First and last day, both included. Hours after midnight belong to the day they began. */
    startsOn: date('starts_on').notNull(),
    endsOn: date('ends_on').notNull(),
    /** ISO weekdays (1 = Monday … 7 = Sunday); null = every day. */
    weekdays: integer('weekdays').array(),
    /** Coupons count the items of this offer too. Off: only items that are not on offer. */
    combineWithCoupons: boolean('combine_with_coupons').notNull().default(false),
    /** Set while the offer is paused. */
    pausedAt: timestamp('paused_at', { withTimezone: true }),
    version: integer('version').notNull().default(1),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    /** Soft delete: earlier offers still decide which before price may be shown later. */
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (t) => [
    unique('offers_id_restaurant_uq').on(t.id, t.restaurantId),
    index('offers_restaurant_ends_idx').on(t.restaurantId, t.endsOn),
    check(
      'offers_kind',
      sql`(${t.kind} = 'percent' and ${t.percent} is not null and ${t.amountOre} is null)
        or (${t.kind} = 'amount' and ${t.amountOre} is not null and ${t.percent} is null)
        or (${t.kind} = 'price' and ${t.percent} is null and ${t.amountOre} is null)`,
    ),
    check(
      'offers_percent',
      sql`${t.percent} is null or ${t.percent} between 1 and ${sql.raw(String(OFFER_PERCENT_MAX))}`,
    ),
    check('offers_amount', sql`${t.amountOre} is null or ${t.amountOre} between 1 and ${maxPrice}`),
    check(
      'offers_days',
      sql`${t.endsOn} >= ${t.startsOn} and ${t.endsOn} - ${t.startsOn} < ${sql.raw(String(OFFER_MAX_DAYS))}`,
    ),
    check(
      'offers_weekdays',
      sql`${t.weekdays} is null or (cardinality(${t.weekdays}) between 1 and 7 and ${t.weekdays} <@ array[1, 2, 3, 4, 5, 6, 7])`,
    ),
  ],
);

/**
 * Daily hours of an offer; none = all day. An end not after the start crosses midnight
 * (22:00–02:00); 24:00 is allowed as an end. The end is exclusive: 14:00–17:00 is over at 17:00.
 */
export const offerWindows = pgTable(
  'offer_windows',
  {
    id: idColumn(),
    restaurantId: restaurantId(),
    offerId: uuid('offer_id').notNull(),
    startsAt: time('starts_at').notNull(),
    endsAt: time('ends_at').notNull(),
  },
  (t) => [
    foreignKey({
      name: 'offer_windows_offer_same_restaurant_fk',
      columns: [t.offerId, t.restaurantId],
      foreignColumns: [offers.id, offers.restaurantId],
    }).onDelete('cascade'),
    index('offer_windows_offer_idx').on(t.offerId),
    check('offer_windows_hours', sql`${t.startsAt} <> ${t.endsAt} and ${t.startsAt} < '24:00'`),
  ],
);

/**
 * The items on offer. Percent and amount offers have one row per item (all its sizes); new-price
 * offers have a price per row, and a row per size when the item has sizes.
 */
export const offerItems = pgTable(
  'offer_items',
  {
    id: idColumn(),
    restaurantId: restaurantId(),
    offerId: uuid('offer_id').notNull(),
    itemId: uuid('item_id').notNull(),
    variantId: uuid('variant_id').references(() => itemVariants.id, { onDelete: 'cascade' }),
    priceOre: integer('price_ore'),
  },
  (t) => [
    foreignKey({
      name: 'offer_items_offer_same_restaurant_fk',
      columns: [t.offerId, t.restaurantId],
      foreignColumns: [offers.id, offers.restaurantId],
    }).onDelete('cascade'),
    foreignKey({
      name: 'offer_items_item_same_restaurant_fk',
      columns: [t.itemId, t.restaurantId],
      foreignColumns: [menuItems.id, menuItems.restaurantId],
    }).onDelete('cascade'),
    unique('offer_items_once_uq').on(t.offerId, t.itemId, t.variantId).nullsNotDistinct(),
    index('offer_items_item_idx').on(t.itemId),
    check(
      'offer_items_price',
      sql`${t.priceOre} is null or ${t.priceOre} between 1 and ${maxPrice}`,
    ),
  ],
);

/**
 * ⚖️ Every normal price an item (or size) has had and when: the evidence behind a before price.
 * Written by database triggers on `menu_items` and `item_variants` (migration 0035), so the menu
 * editor, imports and scripts cannot forget it. The open row (`valid_until` null) is today's price.
 */
export const menuPriceHistory = pgTable(
  'menu_price_history',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    restaurantId: restaurantId(),
    itemId: uuid('item_id').notNull(),
    /** Null: the item's own price (items without sizes). */
    variantId: uuid('variant_id').references(() => itemVariants.id, { onDelete: 'cascade' }),
    priceOre: integer('price_ore').notNull(),
    validFrom: timestamp('valid_from', { withTimezone: true }).notNull(),
    validUntil: timestamp('valid_until', { withTimezone: true }),
  },
  (t) => [
    foreignKey({
      name: 'menu_price_history_item_same_restaurant_fk',
      columns: [t.itemId, t.restaurantId],
      foreignColumns: [menuItems.id, menuItems.restaurantId],
    }).onDelete('cascade'),
    index('menu_price_history_item_idx').on(t.itemId, t.variantId, t.validFrom),
    uniqueIndex('menu_price_history_open_item_uq')
      .on(t.itemId)
      .where(sql`${t.validUntil} is null and ${t.variantId} is null`),
    uniqueIndex('menu_price_history_open_variant_uq')
      .on(t.variantId)
      .where(sql`${t.validUntil} is null and ${t.variantId} is not null`),
    check(
      'menu_price_history_period',
      sql`${t.validUntil} is null or ${t.validUntil} >= ${t.validFrom}`,
    ),
  ],
);

export type Offer = typeof offers.$inferSelect;
export type OfferWindow = typeof offerWindows.$inferSelect;
export type OfferItem = typeof offerItems.$inferSelect;
export type MenuPrice = typeof menuPriceHistory.$inferSelect;

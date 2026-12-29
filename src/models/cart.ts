import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import type { ComboChoicePick } from '../config/combos.js';
import { customerAddresses } from './addresses.js';
import { combos } from './combos.js';
import { createdAt, geographyPoint, idColumn, updatedAt } from './columns.js';
import { menuItems } from './menu.js';
import { restaurants } from './merchants.js';
import { customers } from './users.js';

/** The delivery address as chosen, so later edits to a saved address do not move an open cart. */
export interface CartAddress {
  darId: string;
  street: string;
  houseNo: string;
  floor: string | null;
  door: string | null;
  postcode: string;
  city: string;
}

export const FULFILMENTS = ['delivery', 'pickup'] as const;
export type Fulfilment = (typeof FULFILMENTS)[number];

/**
 * One active cart per customer or per guest token (F12). Prices are never stored as truth: they
 * are computed on read from the live menu (pricing.service). The guest token is stored hashed.
 */
export const carts = pgTable(
  'carts',
  {
    id: idColumn(),
    customerId: uuid('customer_id').references(() => customers.userId, { onDelete: 'cascade' }),
    guestTokenHash: text('guest_token_hash'),
    addressId: uuid('address_id').references(() => customerAddresses.id, {
      onDelete: 'set null',
    }),
    address: jsonb('address').$type<CartAddress>(),
    addressPoint: geographyPoint('address_point'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex('carts_customer_uq')
      .on(t.customerId)
      .where(sql`${t.customerId} is not null`),
    uniqueIndex('carts_guest_token_uq')
      .on(t.guestTokenHash)
      .where(sql`${t.guestTokenHash} is not null`),
    index('carts_expires_idx').on(t.expiresAt),
    check('carts_one_owner', sql`(${t.customerId} is null) <> (${t.guestTokenHash} is null)`),
    check('carts_address_pair', sql`(${t.address} is null) = (${t.addressPoint} is null)`),
  ],
);

/**
 * A line: item + variant + options + note, or a combo with its picked parts (F28). `config_hash` identifies the configuration, so adding
 * the same one again raises the quantity. `price_seen_ore` is the unit price the customer last
 * saw (informational PRICE_CHANGED notice), never the price charged.
 */
export const cartItems = pgTable(
  'cart_items',
  {
    id: idColumn(),
    cartId: uuid('cart_id')
      .notNull()
      .references(() => carts.id, { onDelete: 'cascade' }),
    restaurantId: uuid('restaurant_id')
      .notNull()
      .references(() => restaurants.id, { onDelete: 'cascade' }),
    /** An item line; null for a combo line (F28). */
    itemId: uuid('item_id').references(() => menuItems.id, { onDelete: 'cascade' }),
    /** F28: a combo line, with the parts picked per slot. */
    comboId: uuid('combo_id').references(() => combos.id, { onDelete: 'cascade' }),
    comboChoices: jsonb('combo_choices').$type<ComboChoicePick[]>(),
    /** No FK: variants can be deleted; the line is then flagged ITEM_UNAVAILABLE. */
    variantId: uuid('variant_id'),
    optionIds: uuid('option_ids')
      .array()
      .notNull()
      .default(sql`'{}'::uuid[]`),
    qty: integer('qty').notNull(),
    note: text('note'),
    configHash: text('config_hash').notNull(),
    priceSeenOre: integer('price_seen_ore'),
    /** F39: the person in a group order who added the line (null: the cart's owner). */
    participantId: uuid('participant_id').references((): AnyPgColumn => groupOrderParticipants.id, {
      onDelete: 'cascade',
    }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('cart_items_config_uq').on(t.cartId, t.restaurantId, t.configHash),
    index('cart_items_cart_idx').on(t.cartId),
    check('cart_items_qty', sql`${t.qty} between 1 and 99`),
    check(
      'cart_items_kind',
      sql`(${t.itemId} is null) <> (${t.comboId} is null) and (${t.comboId} is null) = (${t.comboChoices} is null)`,
    ),
    check('cart_items_note', sql`${t.note} is null or char_length(${t.note}) <= 200`),
  ],
);

/** Per restaurant in a cart: delivery or pickup, ASAP or a slot, a note for the kitchen. */
export const cartRestaurantPrefs = pgTable(
  'cart_restaurant_prefs',
  {
    cartId: uuid('cart_id')
      .notNull()
      .references(() => carts.id, { onDelete: 'cascade' }),
    restaurantId: uuid('restaurant_id')
      .notNull()
      .references(() => restaurants.id, { onDelete: 'cascade' }),
    fulfilment: text('fulfilment', { enum: FULFILMENTS }).notNull(),
    /** null = as soon as possible. */
    scheduledFor: timestamp('scheduled_for', { withTimezone: true }),
    note: text('note'),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ columns: [t.cartId, t.restaurantId] }),
    check('cart_prefs_note', sql`${t.note} is null or char_length(${t.note}) <= 300`),
  ],
);

export const GROUP_ORDER_STATUSES = ['open', 'locked'] as const;
export type GroupOrderStatus = (typeof GROUP_ORDER_STATUSES)[number];

/**
 * F39: one restaurant of a cart that others may add food to with a link. The token only opens
 * the shared list: never the address, phone or payment. Deleted when the host closes it, places
 * the order, or the cart goes.
 */
export const groupOrders = pgTable(
  'group_orders',
  {
    id: idColumn(),
    cartId: uuid('cart_id')
      .notNull()
      .references(() => carts.id, { onDelete: 'cascade' }),
    restaurantId: uuid('restaurant_id')
      .notNull()
      .references(() => restaurants.id, { onDelete: 'cascade' }),
    /** In the link the host shares (128 random bits). */
    token: text('token').notNull(),
    hostName: text('host_name').notNull(),
    status: text('status', { enum: GROUP_ORDER_STATUSES }).notNull().default('open'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('group_orders_token_uq').on(t.token),
    uniqueIndex('group_orders_cart_restaurant_uq').on(t.cartId, t.restaurantId),
  ],
);

export const groupOrderParticipants = pgTable(
  'group_order_participants',
  {
    id: idColumn(),
    groupId: uuid('group_id')
      .notNull()
      .references(() => groupOrders.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    /** sha256 of the key only this person's browser or app holds. */
    keyHash: text('key_hash').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('group_order_participants_name_uq').on(t.groupId, sql`lower(${t.name})`),
    uniqueIndex('group_order_participants_key_uq').on(t.keyHash),
  ],
);

export type GroupOrder = typeof groupOrders.$inferSelect;
export type GroupOrderParticipant = typeof groupOrderParticipants.$inferSelect;
export type Cart = typeof carts.$inferSelect;
export type CartItem = typeof cartItems.$inferSelect;
export type CartPrefs = typeof cartRestaurantPrefs.$inferSelect;

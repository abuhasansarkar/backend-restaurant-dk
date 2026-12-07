import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { COMBO_SLOT_SELECT_MAX } from '../config/combos.js';
import { MAX_PRICE_ORE } from '../config/menu.js';
import { createdAt, idColumn, updatedAt } from './columns.js';
import { menuCategories, menuItems } from './menu.js';
import { restaurants } from './merchants.js';

/*
 * Combos / meal deals (F28). Like the menu (F08), every table carries restaurant_id and composite
 * foreign keys (id, restaurant_id) keep a combo, its slots and the items it offers in one
 * restaurant, whatever the application code does. Prices are integer øre including VAT.
 */

const restaurantId = () =>
  uuid('restaurant_id')
    .notNull()
    .references(() => restaurants.id, { onDelete: 'cascade' });

const price = (column: string) =>
  sql`${sql.identifier(column)} between 0 and ${sql.raw(String(MAX_PRICE_ORE))}`;

export const combos = pgTable(
  'combos',
  {
    id: idColumn(),
    restaurantId: restaurantId(),
    /** Where the menu shows it; null = the "Menuer" group. */
    categoryId: uuid('category_id'),
    nameDa: text('name_da').notNull(),
    nameEn: text('name_en'),
    descriptionDa: text('description_da'),
    descriptionEn: text('description_en'),
    /** The bundle price; the parts' own prices do not count (supplements are added). */
    priceOre: integer('price_ore').notNull(),
    isAvailable: boolean('is_available').notNull().default(true),
    sort: integer('sort').notNull().default(0),
    version: integer('version').notNull().default(1),
    /** Soft delete: placed orders keep their snapshot, carts flag the line. */
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('combos_id_restaurant_uq').on(t.id, t.restaurantId),
    foreignKey({
      name: 'combos_category_same_restaurant_fk',
      columns: [t.categoryId, t.restaurantId],
      foreignColumns: [menuCategories.id, menuCategories.restaurantId],
      // Checked at the end of the statement, so deleting a restaurant cascades cleanly.
    }).onDelete('no action'),
    index('combos_restaurant_idx').on(t.restaurantId, t.sort),
    check('combos_price', price('price_ore')),
  ],
);

/** "Vælg en pizza": how many parts to pick from this slot. */
export const comboSlots = pgTable(
  'combo_slots',
  {
    id: idColumn(),
    restaurantId: restaurantId(),
    comboId: uuid('combo_id').notNull(),
    nameDa: text('name_da').notNull(),
    nameEn: text('name_en'),
    minSelect: integer('min_select').notNull().default(1),
    maxSelect: integer('max_select').notNull().default(1),
    /** The same choice may be picked more than once ("2 × Margherita"). */
    allowRepeat: boolean('allow_repeat').notNull().default(false),
    sort: integer('sort').notNull().default(0),
  },
  (t) => [
    unique('combo_slots_id_restaurant_uq').on(t.id, t.restaurantId),
    foreignKey({
      name: 'combo_slots_combo_same_restaurant_fk',
      columns: [t.comboId, t.restaurantId],
      foreignColumns: [combos.id, combos.restaurantId],
    }).onDelete('cascade'),
    index('combo_slots_combo_idx').on(t.comboId, t.sort),
    check(
      'combo_slots_select',
      sql`${t.minSelect} >= 1 and ${t.minSelect} <= ${t.maxSelect} and ${t.maxSelect} <= ${sql.raw(String(COMBO_SLOT_SELECT_MAX))}`,
    ),
  ],
);

/** A menu item (optionally one of its variants) offered in a slot, with an optional supplement. */
export const comboSlotChoices = pgTable(
  'combo_slot_choices',
  {
    id: idColumn(),
    restaurantId: restaurantId(),
    slotId: uuid('slot_id').notNull(),
    itemId: uuid('item_id').notNull(),
    /** No FK: variants are replaced with their item; a missing one makes the choice unavailable. */
    variantId: uuid('variant_id'),
    supplementOre: integer('supplement_ore').notNull().default(0),
    sort: integer('sort').notNull().default(0),
  },
  (t) => [
    foreignKey({
      name: 'combo_slot_choices_slot_same_restaurant_fk',
      columns: [t.slotId, t.restaurantId],
      foreignColumns: [comboSlots.id, comboSlots.restaurantId],
    }).onDelete('cascade'),
    foreignKey({
      name: 'combo_slot_choices_item_same_restaurant_fk',
      columns: [t.itemId, t.restaurantId],
      foreignColumns: [menuItems.id, menuItems.restaurantId],
    }).onDelete('cascade'),
    index('combo_slot_choices_slot_idx').on(t.slotId, t.sort),
    index('combo_slot_choices_item_idx').on(t.itemId),
    check('combo_slot_choices_supplement', price('supplement_ore')),
  ],
);

export type Combo = typeof combos.$inferSelect;
export type ComboSlot = typeof comboSlots.$inferSelect;
export type ComboSlotChoice = typeof comboSlotChoices.$inferSelect;

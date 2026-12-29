import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  time,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { ALLERGEN_LEVELS, DEFAULT_VAT_RATE_BP, MAX_PRICE_ORE } from '../config/menu.js';
import { createdAt, idColumn, updatedAt } from './columns.js';
import { restaurants } from './merchants.js';
import { users } from './users.js';

/*
 * Menu (F08). Every table carries restaurant_id; composite foreign keys (id, restaurant_id)
 * guarantee that an item, its category, variants, groups and options all belong to the same
 * restaurant — a cross-tenant link cannot be stored, whatever the application code does.
 * Prices are integer øre including VAT.
 */

const restaurantId = () =>
  uuid('restaurant_id')
    .notNull()
    .references(() => restaurants.id, { onDelete: 'cascade' });

export const menuCategories = pgTable(
  'menu_categories',
  {
    id: idColumn(),
    restaurantId: restaurantId(),
    nameDa: text('name_da').notNull(),
    nameEn: text('name_en'),
    descriptionDa: text('description_da'),
    descriptionEn: text('description_en'),
    sort: integer('sort').notNull().default(0),
    /** Daily time window in Copenhagen time (lunch menu); may cross midnight. Both or neither. */
    availableFrom: time('available_from'),
    availableUntil: time('available_until'),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('menu_categories_id_restaurant_uq').on(t.id, t.restaurantId),
    index('menu_categories_restaurant_idx').on(t.restaurantId, t.sort),
    check(
      'menu_categories_window_pair',
      sql`(${t.availableFrom} is null) = (${t.availableUntil} is null)`,
    ),
  ],
);

export const menuItems = pgTable(
  'menu_items',
  {
    id: idColumn(),
    restaurantId: restaurantId(),
    categoryId: uuid('category_id').notNull(),
    /** External key for imports (idempotent upserts). */
    sku: text('sku'),
    nameDa: text('name_da').notNull(),
    nameEn: text('name_en'),
    descriptionDa: text('description_da'),
    descriptionEn: text('description_en'),
    /** The price when the item has no variants; with variants each variant has its own price. */
    basePriceOre: integer('base_price_ore').notNull(),
    vatRateBp: integer('vat_rate_bp').notNull().default(DEFAULT_VAT_RATE_BP),
    isAvailable: boolean('is_available').notNull().default(true),
    soldOutUntil: timestamp('sold_out_until', { withTimezone: true }),
    dietaryFlags: text('dietary_flags')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    deliveryAllowed: boolean('delivery_allowed').notNull().default(true),
    pickupAllowed: boolean('pickup_allowed').notNull().default(true),
    /** F37 ⚖️: sold only from this age (alcohol, energy drinks); null = no limit. */
    minAge: integer('min_age'),
    /** ⚖️ Set when the allergens were explicitly declared (possibly "none"). Null = never public. */
    allergensDeclaredAt: timestamp('allergens_declared_at', { withTimezone: true }),
    sort: integer('sort').notNull().default(0),
    /** Soft delete: ordered items stay referable (orders keep snapshots anyway, F13). */
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('menu_items_id_restaurant_uq').on(t.id, t.restaurantId),
    foreignKey({
      name: 'menu_items_category_same_restaurant_fk',
      columns: [t.categoryId, t.restaurantId],
      foreignColumns: [menuCategories.id, menuCategories.restaurantId],
    }).onDelete('restrict'),
    index('menu_items_restaurant_category_idx').on(t.restaurantId, t.categoryId, t.sort),
    uniqueIndex('menu_items_sku_uq')
      .on(t.restaurantId, t.sku)
      .where(sql`${t.sku} is not null and ${t.deletedAt} is null`),
    index('menu_items_sold_out_idx')
      .on(t.soldOutUntil)
      .where(sql`${t.soldOutUntil} is not null`),
    check('menu_items_min_age', sql`${t.minAge} is null or ${t.minAge} in (16, 18)`),
    check(
      'menu_items_price_range',
      sql`${t.basePriceOre} between 0 and ${sql.raw(String(MAX_PRICE_ORE))}`,
    ),
    check('menu_items_vat_range', sql`${t.vatRateBp} between 0 and 2500`),
    check('menu_items_fulfilment', sql`${t.deliveryAllowed} or ${t.pickupAllowed}`),
  ],
);

/** Sizes ("Lille / Stor / Familie") with absolute prices; exactly one default per item. */
export const itemVariants = pgTable(
  'item_variants',
  {
    id: idColumn(),
    restaurantId: restaurantId(),
    itemId: uuid('item_id').notNull(),
    nameDa: text('name_da').notNull(),
    nameEn: text('name_en'),
    priceOre: integer('price_ore').notNull(),
    isDefault: boolean('is_default').notNull().default(false),
    sort: integer('sort').notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: 'item_variants_item_same_restaurant_fk',
      columns: [t.itemId, t.restaurantId],
      foreignColumns: [menuItems.id, menuItems.restaurantId],
    }).onDelete('cascade'),
    index('item_variants_item_idx').on(t.itemId, t.sort),
    uniqueIndex('item_variants_one_default_uq')
      .on(t.itemId)
      .where(sql`${t.isDefault}`),
    check(
      'item_variants_price_range',
      sql`${t.priceOre} between 0 and ${sql.raw(String(MAX_PRICE_ORE))}`,
    ),
  ],
);

/** "Choose sauce (choose 1)", "Extra toppings (0–5)". Reusable across items. */
export const modifierGroups = pgTable(
  'modifier_groups',
  {
    id: idColumn(),
    restaurantId: restaurantId(),
    /** Optional stable key for imports ("toppings"). */
    code: text('code'),
    nameDa: text('name_da').notNull(),
    nameEn: text('name_en'),
    minSelect: integer('min_select').notNull().default(0),
    maxSelect: integer('max_select').notNull().default(1),
    sort: integer('sort').notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('modifier_groups_id_restaurant_uq').on(t.id, t.restaurantId),
    uniqueIndex('modifier_groups_code_uq')
      .on(t.restaurantId, t.code)
      .where(sql`${t.code} is not null`),
    check(
      'modifier_groups_rule',
      sql`${t.minSelect} >= 0 and ${t.maxSelect} >= 1 and ${t.maxSelect} >= ${t.minSelect}`,
    ),
  ],
);

export const modifierOptions = pgTable(
  'modifier_options',
  {
    id: idColumn(),
    restaurantId: restaurantId(),
    groupId: uuid('group_id').notNull(),
    nameDa: text('name_da').notNull(),
    nameEn: text('name_en'),
    /** Added to the item price; negative for "without …". */
    priceDeltaOre: integer('price_delta_ore').notNull().default(0),
    isAvailable: boolean('is_available').notNull().default(true),
    sort: integer('sort').notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: 'modifier_options_group_same_restaurant_fk',
      columns: [t.groupId, t.restaurantId],
      foreignColumns: [modifierGroups.id, modifierGroups.restaurantId],
    }).onDelete('cascade'),
    index('modifier_options_group_idx').on(t.groupId, t.sort),
    check(
      'modifier_options_delta_range',
      sql`${t.priceDeltaOre} between -${sql.raw(String(MAX_PRICE_ORE))} and ${sql.raw(String(MAX_PRICE_ORE))}`,
    ),
  ],
);

export const menuItemModifierGroups = pgTable(
  'menu_item_modifier_groups',
  {
    itemId: uuid('item_id').notNull(),
    groupId: uuid('group_id').notNull(),
    restaurantId: restaurantId(),
    sort: integer('sort').notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.itemId, t.groupId] }),
    foreignKey({
      name: 'mimg_item_same_restaurant_fk',
      columns: [t.itemId, t.restaurantId],
      foreignColumns: [menuItems.id, menuItems.restaurantId],
    }).onDelete('cascade'),
    foreignKey({
      name: 'mimg_group_same_restaurant_fk',
      columns: [t.groupId, t.restaurantId],
      foreignColumns: [modifierGroups.id, modifierGroups.restaurantId],
    }).onDelete('cascade'),
    index('mimg_group_idx').on(t.groupId),
  ],
);

/** The 14 EU allergens (seeded; Danish names to be reviewed against Fødevarestyrelsen's terms). */
export const allergens = pgTable('allergens', {
  code: text('code').primaryKey(),
  nameDa: text('name_da').notNull(),
  nameEn: text('name_en').notNull(),
  sort: integer('sort').notNull().default(0),
});

export const menuItemAllergens = pgTable(
  'menu_item_allergens',
  {
    itemId: uuid('item_id').notNull(),
    restaurantId: restaurantId(),
    allergenCode: text('allergen_code')
      .notNull()
      .references(() => allergens.code, { onDelete: 'restrict' }),
    level: text('level', { enum: ALLERGEN_LEVELS }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.itemId, t.allergenCode] }),
    foreignKey({
      name: 'mia_item_same_restaurant_fk',
      columns: [t.itemId, t.restaurantId],
      foreignColumns: [menuItems.id, menuItems.restaurantId],
    }).onDelete('cascade'),
  ],
);

export const MENU_IMPORT_STATUSES = ['dry_run', 'applied', 'failed'] as const;

/** Import history (onboarding team / merchants), with the diff summary. */
export const menuImports = pgTable(
  'menu_imports',
  {
    id: idColumn(),
    restaurantId: restaurantId(),
    format: text('format', { enum: ['csv', 'json'] }).notNull(),
    status: text('status', { enum: MENU_IMPORT_STATUSES }).notNull(),
    summary: jsonb('summary').$type<Record<string, unknown>>().notNull(),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [index('menu_imports_restaurant_idx').on(t.restaurantId, t.createdAt)],
);

export type MenuCategory = typeof menuCategories.$inferSelect;
export type MenuItem = typeof menuItems.$inferSelect;
export type ItemVariant = typeof itemVariants.$inferSelect;
export type ModifierGroup = typeof modifierGroups.$inferSelect;
export type ModifierOption = typeof modifierOptions.$inferSelect;

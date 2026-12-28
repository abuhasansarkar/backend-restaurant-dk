import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  date,
  index,
  integer,
  pgTable,
  primaryKey,
  smallint,
  text,
  time,
  uuid,
} from 'drizzle-orm/pg-core';
import { createdAt, idColumn } from './columns.js';
import { restaurants } from './merchants.js';

/** `all` applies to delivery and pickup. */
export const HOURS_SERVICES = ['all', 'delivery', 'pickup'] as const;
export type HoursService = (typeof HOURS_SERVICES)[number];

/**
 * Weekly opening hours (F06). An interval whose closing time is not after its opening time
 * crosses midnight and belongs to the opening day (Sat 17:00–02:00 covers Sunday 01:00).
 * 24:00 is allowed as a closing time (open until midnight; 00:00–24:00 = all day).
 */
export const openingHours = pgTable(
  'opening_hours',
  {
    id: idColumn(),
    restaurantId: uuid('restaurant_id')
      .notNull()
      .references(() => restaurants.id, { onDelete: 'cascade' }),
    weekday: smallint('weekday').notNull(), // ISO 1 = Monday … 7 = Sunday
    service: text('service', { enum: HOURS_SERVICES }).notNull().default('all'),
    opensAt: time('opens_at').notNull(),
    closesAt: time('closes_at').notNull(),
  },
  (t) => [
    check('opening_hours_weekday', sql`${t.weekday} between 1 and 7`),
    index('opening_hours_restaurant_idx').on(t.restaurantId),
  ],
);

/**
 * Date overrides. If any row exists for a date and service, it replaces the weekly hours for that
 * service on that date: either one `closed` row, or one or more intervals.
 */
export const specialHours = pgTable(
  'special_hours',
  {
    id: idColumn(),
    restaurantId: uuid('restaurant_id')
      .notNull()
      .references(() => restaurants.id, { onDelete: 'cascade' }),
    date: date('date').notNull(),
    service: text('service', { enum: HOURS_SERVICES }).notNull().default('all'),
    closed: boolean('closed').notNull().default(false),
    opensAt: time('opens_at'),
    closesAt: time('closes_at'),
    note: text('note'),
    createdAt: createdAt(),
  },
  (t) => [
    check(
      'special_hours_shape',
      sql`(${t.closed} and ${t.opensAt} is null and ${t.closesAt} is null) or (not ${t.closed} and ${t.opensAt} is not null and ${t.closesAt} is not null)`,
    ),
    index('special_hours_restaurant_date_idx').on(t.restaurantId, t.date),
  ],
);

/** Cuisine tags (seeded in the migration; list approved before launch, F06 checklist). */
export const cuisines = pgTable('cuisines', {
  code: text('code').primaryKey(),
  /** What its image is attached to (media rows refer to uuids). */
  id: uuid('id').notNull().unique().defaultRandom(),
  nameDa: text('name_da').notNull(),
  nameEn: text('name_en').notNull(),
  sort: integer('sort').notNull().default(0),
});

export const restaurantCuisines = pgTable(
  'restaurant_cuisines',
  {
    restaurantId: uuid('restaurant_id')
      .notNull()
      .references(() => restaurants.id, { onDelete: 'cascade' }),
    cuisineCode: text('cuisine_code')
      .notNull()
      .references(() => cuisines.code, { onDelete: 'restrict' }),
  },
  (t) => [
    primaryKey({ columns: [t.restaurantId, t.cuisineCode] }),
    index('restaurant_cuisines_cuisine_idx').on(t.cuisineCode),
  ],
);

export type OpeningHoursRow = typeof openingHours.$inferSelect;
export type SpecialHoursRow = typeof specialHours.$inferSelect;

import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  customType,
  index,
  integer,
  pgTable,
  text,
  uuid,
} from 'drizzle-orm/pg-core';
import { createdAt, idColumn, updatedAt } from './columns.js';
import { restaurants } from './merchants.js';

/**
 * geography(MultiPolygon,4326). Written and read through SQL (ST_GeomFromGeoJSON / ST_AsGeoJSON)
 * in the zone service; the TypeScript side never handles WKB.
 */
const geographyMultiPolygon = customType<{ data: string; driverData: string }>({
  dataType: () => 'geography(MultiPolygon,4326)',
});

export const ZONE_KINDS = ['polygon', 'radius'] as const;
export type ZoneKind = (typeof ZONE_KINDS)[number];

/**
 * Where a restaurant delivers (F10). Radius zones are stored as a buffered polygon around the
 * restaurant, so eligibility is always `ST_Covers(area, point)`. Overlaps: lowest priority wins.
 */
export const deliveryZones = pgTable(
  'delivery_zones',
  {
    id: idColumn(),
    restaurantId: uuid('restaurant_id')
      .notNull()
      .references(() => restaurants.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    kind: text('kind', { enum: ZONE_KINDS }).notNull(),
    radiusM: integer('radius_m'),
    area: geographyMultiPolygon('area').notNull(),
    deliveryFeeOre: integer('delivery_fee_ore').notNull(),
    minOrderOre: integer('min_order_ore').notNull().default(0),
    extraMinutes: integer('extra_minutes').notNull().default(0),
    priority: integer('priority').notNull().default(0),
    active: boolean('active').notNull().default(true),
    /** Polygon zones after the restaurant moved: still used, but the merchant should check them. */
    needsReview: boolean('needs_review').notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('delivery_zones_restaurant_idx').on(t.restaurantId, t.priority),
    index('delivery_zones_area_gist').using('gist', t.area),
    check(
      'delivery_zones_radius',
      sql`(${t.kind} = 'radius') = (${t.radiusM} IS NOT NULL) AND (${t.radiusM} IS NULL OR ${t.radiusM} BETWEEN 300 AND 15000)`,
    ),
    check('delivery_zones_fee', sql`${t.deliveryFeeOre} BETWEEN 0 AND 20000`),
    check('delivery_zones_min_order', sql`${t.minOrderOre} BETWEEN 0 AND 100000`),
    check('delivery_zones_extra_minutes', sql`${t.extraMinutes} BETWEEN 0 AND 90`),
    check('delivery_zones_priority', sql`${t.priority} BETWEEN 0 AND 100`),
  ],
);

export type DeliveryZoneRow = typeof deliveryZones.$inferSelect;

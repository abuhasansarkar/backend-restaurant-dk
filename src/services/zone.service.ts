import { and, asc, count, eq, inArray, sql, type SQL } from 'drizzle-orm';
import type { Db } from '../config/db.js';
import {
  MAX_ZONE_AREA_KM2,
  MAX_ZONE_DISTANCE_M,
  MAX_ZONE_VERTICES,
  MAX_ZONES_PER_RESTAURANT,
  RADIUS_QUAD_SEGMENTS,
} from '../config/zones.js';
import type { GeoPoint } from '../models/columns.js';
import { restaurants, type Restaurant } from '../models/merchants.js';
import { deliveryZones } from '../models/zones.js';
import type { DbOrTx } from '../repositories/users.repository.js';
import { AppError, Errors } from '../utils/errors.js';
import type {
  CreateZoneBody,
  UpdateZoneBody,
  ZoneGeometry,
} from '../validators/zone.validators.js';
import { recordAudit, type AuditContext } from './audit.service.js';
import { enqueueEvent } from './outbox.service.js';

export const ZONE_EVENTS = { changed: 'zones.changed' } as const;

export interface ZoneScope {
  restaurantId: string;
  merchantId: string;
}

const VISIBLE_STATUSES = ['live', 'paused'] as const;

export const ZoneErrors = {
  invalid: (reason: string) =>
    new AppError('ZONE_GEOMETRY_INVALID', 400, 'The delivery area is not a valid shape', {
      reason,
    }),
  tooLarge: (km2: number) =>
    new AppError('ZONE_TOO_LARGE', 400, `A zone can cover at most ${MAX_ZONE_AREA_KM2} km²`, {
      areaKm2: Math.round(km2),
      maxKm2: MAX_ZONE_AREA_KM2,
    }),
  tooFar: () =>
    new AppError(
      'ZONE_TOO_FAR',
      400,
      `The zone must include the restaurant or be within ${MAX_ZONE_DISTANCE_M / 1000} km of it`,
    ),
  limit: () =>
    new AppError(
      'ZONE_LIMIT_REACHED',
      409,
      `At most ${MAX_ZONES_PER_RESTAURANT} delivery zones per restaurant`,
    ),
  locationRequired: () =>
    new AppError('LOCATION_REQUIRED', 409, 'Set the restaurant address and pin first'),
  kindMismatch: () =>
    new AppError(
      'ZONE_KIND_MISMATCH',
      400,
      'Polygon zones take `geojson`, radius zones take `radiusM`; create a new zone to change kind',
    ),
  lastZone: () =>
    new AppError(
      'NO_DELIVERY_ZONE_OR_PICKUP',
      409,
      'A live restaurant needs an active delivery zone or pickup: enable pickup first',
    ),
};

/** WGS84 point as PostGIS geography. */
export const pointSql = (p: GeoPoint): SQL =>
  sql`ST_SetSRID(ST_MakePoint(${p.lng}::float8, ${p.lat}::float8), 4326)::geography`;

/** Columns returned to callers (the area as GeoJSON, never WKB). */
export const zoneColumns = {
  id: deliveryZones.id,
  restaurantId: deliveryZones.restaurantId,
  name: deliveryZones.name,
  kind: deliveryZones.kind,
  radiusM: deliveryZones.radiusM,
  deliveryFeeOre: deliveryZones.deliveryFeeOre,
  minOrderOre: deliveryZones.minOrderOre,
  extraMinutes: deliveryZones.extraMinutes,
  priority: deliveryZones.priority,
  active: deliveryZones.active,
  needsReview: deliveryZones.needsReview,
  createdAt: deliveryZones.createdAt,
  updatedAt: deliveryZones.updatedAt,
  geojson: sql<string>`ST_AsGeoJSON(${deliveryZones.area}, 6)`,
  areaKm2: sql<number>`round((ST_Area(${deliveryZones.area}) / 1e6)::numeric, 2)::float8`,
  vertices: sql<number>`ST_NPoints(${deliveryZones.area}::geometry)`,
};

const pricingColumns = {
  id: deliveryZones.id,
  restaurantId: deliveryZones.restaurantId,
  name: deliveryZones.name,
  deliveryFeeOre: deliveryZones.deliveryFeeOre,
  minOrderOre: deliveryZones.minOrderOre,
  extraMinutes: deliveryZones.extraMinutes,
  priority: deliveryZones.priority,
};
export type ZonePricing = {
  id: string;
  restaurantId: string;
  name: string;
  deliveryFeeOre: number;
  minOrderOre: number;
  extraMinutes: number;
  priority: number;
};

const covers = (point: GeoPoint) => sql`ST_Covers(${deliveryZones.area}, ${pointSql(point)})`;

/**
 * The zone that applies to an address: active, covering the point (boundary included), lowest
 * priority first. Used by cart and checkout (F12/F13).
 */
export async function matchZone(
  db: DbOrTx,
  restaurantId: string,
  point: GeoPoint,
): Promise<ZonePricing | null> {
  const [zone] = await db
    .select(pricingColumns)
    .from(deliveryZones)
    .where(
      and(
        eq(deliveryZones.restaurantId, restaurantId),
        eq(deliveryZones.active, true),
        covers(point),
      ),
    )
    .orderBy(asc(deliveryZones.priority), asc(deliveryZones.createdAt))
    .limit(1);
  return zone ?? null;
}

/**
 * Every visible restaurant that delivers to the point, with its matching zone (F11 discovery).
 * One GiST-indexed ST_Covers scan; DISTINCT ON keeps the best zone per restaurant.
 */
export async function eligibleRestaurants(
  db: DbOrTx & Pick<Db, 'selectDistinctOn'>,
  point: GeoPoint,
): Promise<ZonePricing[]> {
  return db
    .selectDistinctOn([deliveryZones.restaurantId], pricingColumns)
    .from(deliveryZones)
    .innerJoin(restaurants, eq(restaurants.id, deliveryZones.restaurantId))
    .where(
      and(
        eq(deliveryZones.active, true),
        eq(restaurants.deliveryEnabled, true),
        inArray(restaurants.status, [...VISIBLE_STATUSES]),
        covers(point),
      ),
    )
    .orderBy(deliveryZones.restaurantId, asc(deliveryZones.priority), asc(deliveryZones.createdAt));
}

export async function activeZoneCount(db: DbOrTx, restaurantId: string): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(deliveryZones)
    .where(and(eq(deliveryZones.restaurantId, restaurantId), eq(deliveryZones.active, true)));
  return row?.n ?? 0;
}

const radiusArea = (center: GeoPoint, radiusM: number): SQL =>
  sql`ST_Multi(ST_Buffer(${pointSql(center)}, ${radiusM}::float8, ${`quad_segs=${RADIUS_QUAD_SEGMENTS}`})::geometry)::geography`;

/**
 * The restaurant moved (F10 §9): radius zones follow it, polygon zones stay but are flagged for
 * review. Runs in the caller's transaction.
 */
export async function recomputeZonesForLocation(
  tx: DbOrTx,
  restaurantId: string,
  location: GeoPoint,
) {
  const moved = await tx.execute<{ id: string }>(sql`
    UPDATE delivery_zones
    SET area = ST_Multi(ST_Buffer(${pointSql(location)}, radius_m::float8, ${`quad_segs=${RADIUS_QUAD_SEGMENTS}`})::geometry)::geography,
        updated_at = now()
    WHERE restaurant_id = ${restaurantId} AND kind = 'radius'
    RETURNING id`);
  const flagged = await tx
    .update(deliveryZones)
    .set({ needsReview: true, updatedAt: new Date() })
    .where(and(eq(deliveryZones.restaurantId, restaurantId), eq(deliveryZones.kind, 'polygon')))
    .returning({ id: deliveryZones.id });
  return { radiusZonesMoved: moved.rows.length, polygonZonesFlagged: flagged.length };
}

interface GeometryCheck {
  valid: boolean;
  reason: string;
  npoints: number;
  km2: number;
  near: boolean;
}

/**
 * Validates a drawn polygon in PostGIS (F10 §6): valid shape, ≤ 1,500 km², near the restaurant;
 * simplified to ≤ 500 vertices. Invalid shapes (e.g. self-intersections) are refused, not
 * auto-repaired: a repair can silently change where the restaurant delivers.
 */
async function polygonArea(tx: DbOrTx, geometry: ZoneGeometry, location: GeoPoint): Promise<SQL> {
  const geojson = JSON.stringify(geometry);
  const geom = sql`ST_SetSRID(ST_GeomFromGeoJSON(${geojson}), 4326)`;
  let check: GeometryCheck;
  try {
    const res = await tx.execute<{
      valid: boolean;
      reason: string;
      npoints: number;
      km2: number;
      near: boolean;
    }>(sql`
      WITH g AS (SELECT ${geom} AS geom)
      SELECT ST_IsValid(geom) AS valid, ST_IsValidReason(geom) AS reason, ST_NPoints(geom) AS npoints,
             ST_Area(geom::geography) / 1e6 AS km2,
             ST_DWithin(geom::geography, ${pointSql(location)}, ${MAX_ZONE_DISTANCE_M}) AS near
      FROM g`);
    check = res.rows[0]!;
  } catch {
    throw ZoneErrors.invalid('Not a readable GeoJSON polygon');
  }
  if (!check.valid) throw ZoneErrors.invalid(check.reason);
  if (Number(check.km2) > MAX_ZONE_AREA_KM2) throw ZoneErrors.tooLarge(Number(check.km2));
  if (!check.near) throw ZoneErrors.tooFar();

  let tolerance = 0;
  if (check.npoints > MAX_ZONE_VERTICES) {
    // ~1 m, doubling until the shape fits (at most ~1 km).
    for (tolerance = 0.00001; tolerance < 0.02; tolerance *= 2) {
      const res = await tx.execute<{ n: number; valid: boolean }>(sql`
        SELECT ST_NPoints(s) AS n, ST_IsValid(s) AS valid
        FROM (SELECT ST_SimplifyPreserveTopology(${geom}, ${tolerance}::float8) AS s) x`);
      const r = res.rows[0]!;
      if (r.valid && r.n <= MAX_ZONE_VERTICES) break;
    }
  }
  return tolerance > 0
    ? sql`ST_Multi(ST_SimplifyPreserveTopology(${geom}, ${tolerance}::float8))::geography`
    : sql`ST_Multi(${geom})::geography`;
}

type ZoneView = Awaited<ReturnType<typeof loadZone>>;
async function loadZone(tx: DbOrTx, restaurantId: string, id: string) {
  const [zone] = await tx
    .select(zoneColumns)
    .from(deliveryZones)
    .where(and(eq(deliveryZones.id, id), eq(deliveryZones.restaurantId, restaurantId)))
    .limit(1);
  if (!zone) throw Errors.notFound('Delivery zone');
  return zone;
}

const pricing = (
  z: Pick<
    ZoneView,
    'name' | 'deliveryFeeOre' | 'minOrderOre' | 'extraMinutes' | 'priority' | 'active'
  >,
) => ({
  name: z.name,
  deliveryFeeOre: z.deliveryFeeOre,
  minOrderOre: z.minOrderOre,
  extraMinutes: z.extraMinutes,
  priority: z.priority,
  active: z.active,
});

export function createZoneService({ db }: { db: Db }) {
  /** Locks the restaurant (serialises zone changes), runs the change, audits it, emits the event. */
  async function change<T>(
    scope: ZoneScope,
    ctx: AuditContext,
    run: (
      tx: DbOrTx,
      restaurant: Restaurant,
    ) => Promise<{
      result: T;
      audit: {
        action: string;
        entityId: string;
        before?: Record<string, unknown> | null;
        after?: Record<string, unknown> | null;
        metadata?: Record<string, unknown>;
      };
    }>,
  ): Promise<T> {
    return db.transaction(async (tx) => {
      const [restaurant] = await tx
        .select()
        .from(restaurants)
        .where(
          and(eq(restaurants.id, scope.restaurantId), eq(restaurants.merchantId, scope.merchantId)),
        )
        .for('update');
      if (!restaurant) throw Errors.notFound('Restaurant');
      const { result, audit } = await run(tx, restaurant);
      await recordAudit(tx, ctx, {
        ...audit,
        entity: 'delivery_zone',
        merchantId: scope.merchantId,
        restaurantId: scope.restaurantId,
      });
      await enqueueEvent(tx, {
        aggregate: 'restaurant',
        aggregateId: scope.restaurantId,
        eventType: ZONE_EVENTS.changed,
        payload: {
          restaurantId: scope.restaurantId,
          merchantId: scope.merchantId,
          slug: restaurant.slug,
        },
      });
      return result;
    });
  }

  /** A live restaurant without pickup must keep at least one active zone. */
  async function guardLastZone(tx: DbOrTx, restaurant: Restaurant, zoneId: string) {
    if (restaurant.status === 'draft' || restaurant.pickupEnabled || !restaurant.deliveryEnabled)
      return;
    const [other] = await tx
      .select({ id: deliveryZones.id })
      .from(deliveryZones)
      .where(
        and(
          eq(deliveryZones.restaurantId, restaurant.id),
          eq(deliveryZones.active, true),
          sql`${deliveryZones.id} <> ${zoneId}`,
        ),
      )
      .limit(1);
    if (!other) throw ZoneErrors.lastZone();
  }

  const areaFor = async (
    tx: DbOrTx,
    restaurant: Restaurant,
    input: { kind: 'polygon' | 'radius'; geojson?: ZoneGeometry; radiusM?: number },
  ) => {
    if (!restaurant.location) throw ZoneErrors.locationRequired();
    return input.kind === 'radius'
      ? radiusArea(restaurant.location, input.radiusM!)
      : polygonArea(tx, input.geojson!, restaurant.location);
  };

  return {
    async list(scope: ZoneScope) {
      return db
        .select(zoneColumns)
        .from(deliveryZones)
        .where(eq(deliveryZones.restaurantId, scope.restaurantId))
        .orderBy(asc(deliveryZones.priority), asc(deliveryZones.createdAt));
    },

    async create(scope: ZoneScope, input: CreateZoneBody, ctx: AuditContext) {
      return change(scope, ctx, async (tx, restaurant) => {
        const [{ n }] = (await tx
          .select({ n: count() })
          .from(deliveryZones)
          .where(eq(deliveryZones.restaurantId, restaurant.id))) as [{ n: number }];
        if (n >= MAX_ZONES_PER_RESTAURANT) throw ZoneErrors.limit();
        const area = await areaFor(tx, restaurant, input);
        const [row] = await tx
          .insert(deliveryZones)
          .values({
            restaurantId: restaurant.id,
            name: input.name,
            kind: input.kind,
            radiusM: input.kind === 'radius' ? input.radiusM! : null,
            area: sql`${area}` as unknown as string,
            deliveryFeeOre: input.deliveryFeeOre,
            minOrderOre: input.minOrderOre,
            extraMinutes: input.extraMinutes,
            priority: input.priority ?? n,
            active: input.active,
          })
          .returning({ id: deliveryZones.id });
        const zone = await loadZone(tx, restaurant.id, row!.id);
        return {
          result: zone,
          audit: {
            action: 'zone.created',
            entityId: zone.id,
            after: {
              ...pricing(zone),
              kind: zone.kind,
              radiusM: zone.radiusM,
              areaKm2: zone.areaKm2,
            },
          },
        };
      });
    },

    async update(scope: ZoneScope, id: string, input: UpdateZoneBody, ctx: AuditContext) {
      return change(scope, ctx, async (tx, restaurant) => {
        const before = await loadZone(tx, restaurant.id, id);
        if (
          (input.geojson !== undefined && before.kind !== 'polygon') ||
          (input.radiusM !== undefined && before.kind !== 'radius')
        ) {
          throw ZoneErrors.kindMismatch();
        }
        const patch: Partial<typeof deliveryZones.$inferInsert> = { updatedAt: new Date() };
        for (const k of [
          'name',
          'deliveryFeeOre',
          'minOrderOre',
          'extraMinutes',
          'priority',
        ] as const) {
          if (input[k] !== undefined) (patch as Record<string, unknown>)[k] = input[k];
        }
        if (input.geojson !== undefined || input.radiusM !== undefined) {
          const area = await areaFor(tx, restaurant, {
            kind: before.kind,
            geojson: input.geojson,
            radiusM: input.radiusM,
          });
          patch.area = sql`${area}` as unknown as string;
          if (input.radiusM !== undefined) patch.radiusM = input.radiusM;
          patch.needsReview = false; // redrawn = reviewed
        }
        await tx.update(deliveryZones).set(patch).where(eq(deliveryZones.id, id));
        const after = await loadZone(tx, restaurant.id, id);
        const changed = Object.fromEntries(
          Object.entries(pricing(after)).filter(
            ([k, v]) => pricing(before)[k as keyof ReturnType<typeof pricing>] !== v,
          ),
        );
        const beforeChanged = Object.fromEntries(
          Object.keys(changed).map((k) => [
            k,
            pricing(before)[k as keyof ReturnType<typeof pricing>],
          ]),
        );
        const areaChanged = before.geojson !== after.geojson;
        return {
          result: after,
          audit: {
            action: 'zone.updated',
            entityId: id,
            before: {
              ...beforeChanged,
              ...(areaChanged ? { areaKm2: before.areaKm2, radiusM: before.radiusM } : {}),
            },
            after: {
              ...changed,
              ...(areaChanged ? { areaKm2: after.areaKm2, radiusM: after.radiusM } : {}),
            },
          },
        };
      });
    },

    async setActive(scope: ZoneScope, id: string, active: boolean, ctx: AuditContext) {
      return change(scope, ctx, async (tx, restaurant) => {
        const before = await loadZone(tx, restaurant.id, id);
        if (!active && before.active) await guardLastZone(tx, restaurant, id);
        await tx
          .update(deliveryZones)
          .set({ active, updatedAt: new Date() })
          .where(eq(deliveryZones.id, id));
        return {
          result: { ...before, active },
          audit: {
            action: active ? 'zone.activated' : 'zone.deactivated',
            entityId: id,
            before: { active: before.active },
            after: { active },
          },
        };
      });
    },

    async delete(scope: ZoneScope, id: string, ctx: AuditContext) {
      return change(scope, ctx, async (tx, restaurant) => {
        const before = await loadZone(tx, restaurant.id, id);
        if (before.active) await guardLastZone(tx, restaurant, id);
        await tx.delete(deliveryZones).where(eq(deliveryZones.id, id));
        return {
          result: undefined,
          audit: {
            action: 'zone.deleted',
            entityId: id,
            before: { ...pricing(before), kind: before.kind, areaKm2: before.areaKm2 },
          },
        };
      });
    },

    /**
     * Public quote for one restaurant and address. null = restaurant not visible. Pricing only:
     * never the shape of the zones (merchant data).
     */
    async quote(slug: string, point: GeoPoint) {
      const [restaurant] = await db
        .select({ id: restaurants.id, deliveryEnabled: restaurants.deliveryEnabled })
        .from(restaurants)
        .where(
          and(
            eq(restaurants.slug, slug.toLowerCase()),
            inArray(restaurants.status, [...VISIBLE_STATUSES]),
          ),
        )
        .limit(1);
      if (!restaurant) return null;
      const zone = restaurant.deliveryEnabled ? await matchZone(db, restaurant.id, point) : null;
      return { deliveryEnabled: restaurant.deliveryEnabled, zone };
    },

    /** Which zones cover a point, and which one applies (merchant "test an address"). */
    async testPoint(scope: ZoneScope, point: GeoPoint) {
      const covering = await db
        .select(pricingColumns)
        .from(deliveryZones)
        .where(and(eq(deliveryZones.restaurantId, scope.restaurantId), covers(point)))
        .orderBy(asc(deliveryZones.priority), asc(deliveryZones.createdAt));
      const activeIds = new Set(
        (
          await db
            .select({ id: deliveryZones.id })
            .from(deliveryZones)
            .where(
              and(
                eq(deliveryZones.restaurantId, scope.restaurantId),
                eq(deliveryZones.active, true),
              ),
            )
        ).map((z) => z.id),
      );
      const withState = covering.map((z) => ({ ...z, active: activeIds.has(z.id) }));
      return { match: withState.find((z) => z.active) ?? null, covering: withState };
    },
  };
}

export type ZoneService = ReturnType<typeof createZoneService>;
export type Zone = ZoneView;

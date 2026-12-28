import { and, asc, eq, gte, inArray, isNotNull, lte, or, sql } from 'drizzle-orm';
import { ratingsFor } from './review.service.js';
import type { Db } from '../config/db.js';
import {
  PIN_MAX_DISTANCE_M,
  PUBLIC_SPECIAL_HOURS_DAYS,
  SPECIAL_HOURS_MAX_DAYS_AHEAD,
} from '../config/restaurant.js';
import type { RestaurantTenantContext } from '../middlewares/tenant.js';
import {
  cuisines,
  openingHours,
  restaurantCuisines,
  specialHours,
  type SpecialHoursRow,
} from '../models/hours.js';
import { media } from '../models/media.js';
import { restaurants, type Restaurant } from '../models/merchants.js';
import { restaurantsRepository } from '../repositories/restaurants.repository.js';
import type { DbOrTx } from '../repositories/users.repository.js';
import { AppError, Errors, getPgConstraint } from '../utils/errors.js';
import { distanceMeters } from '../utils/geo.js';
import { normalizeBusinessPhone } from '../utils/phone.js';
import { addDays, toCopenhagenParts } from '../utils/time.js';
import type {
  OpeningHoursBody,
  PauseBody,
  SpecialHoursBody,
  UpdateRestaurantBody,
} from '../validators/restaurant.validators.js';
import type { AccessService } from './access.service.js';
import { recordAudit, type AuditContext } from './audit.service.js';
import {
  computeStatus,
  HoursValidationError,
  validateSpecialDate,
  validateWeekly,
  type SpecialEntry,
  type WeeklyInterval,
} from './hours.js';
import { attachedMedia, attachMedia, detachMedia } from './media.service.js';
import { enqueueEvent } from './outbox.service.js';
import { goLiveBlockers, uniqueRestaurantSlug } from './restaurant-setup.service.js';
import { activeZoneCount, recomputeZonesForLocation, ZoneErrors } from './zone.service.js';

/** Outbox events (F06 §7): cache busting + Next.js revalidation; later sockets (F14). */
export const RESTAURANT_EVENTS = {
  updated: 'restaurant.updated',
  paused: 'restaurant.paused',
  resumed: 'restaurant.resumed',
} as const;

const hm = (t: string) => t.slice(0, 5);
const IMAGE_FIELDS = [
  ['logoMediaId', 'restaurant_logo'],
  ['coverMediaId', 'restaurant_cover'],
] as const;
const VISIBLE_STATUSES = ['live', 'paused'] as const;

async function emit(
  tx: DbOrTx,
  type: (typeof RESTAURANT_EVENTS)[keyof typeof RESTAURANT_EVENTS],
  r: Pick<Restaurant, 'id' | 'merchantId' | 'slug'>,
  extra: Record<string, unknown> = {},
) {
  await enqueueEvent(tx, {
    aggregate: 'restaurant',
    aggregateId: r.id,
    eventType: type,
    payload: { restaurantId: r.id, merchantId: r.merchantId, slug: r.slug, ...extra },
  });
}

function toHoursError(err: unknown): never {
  if (err instanceof HoursValidationError) {
    throw new AppError(err.code, 400, err.message, err.details);
  }
  throw err;
}

export const weeklyRow = (r: {
  weekday: number;
  service: WeeklyInterval['service'];
  opensAt: string;
  closesAt: string;
}): WeeklyInterval => ({
  weekday: r.weekday,
  service: r.service,
  opensAt: hm(r.opensAt),
  closesAt: hm(r.closesAt),
});

export const specialEntry = (r: SpecialHoursRow): SpecialEntry => ({
  date: r.date,
  service: r.service,
  closed: r.closed,
  opensAt: r.opensAt && hm(r.opensAt),
  closesAt: r.closesAt && hm(r.closesAt),
});

/** Weekly hours and the special hours of [fromDate, toDate] of one restaurant. */
export async function loadHours(
  db: DbOrTx,
  restaurantId: string,
  fromDate: string,
  toDate: string,
) {
  const weekly = await db
    .select()
    .from(openingHours)
    .where(eq(openingHours.restaurantId, restaurantId))
    .orderBy(asc(openingHours.weekday), asc(openingHours.opensAt));
  const specials = await db
    .select()
    .from(specialHours)
    .where(
      and(
        eq(specialHours.restaurantId, restaurantId),
        gte(specialHours.date, fromDate),
        lte(specialHours.date, toDate),
      ),
    )
    .orderBy(asc(specialHours.date), asc(specialHours.opensAt));
  return {
    weekly: weekly.map(weeklyRow),
    specialRows: specials,
    specials: specials.map(specialEntry),
  };
}

async function cuisinesOf(db: DbOrTx, restaurantId: string) {
  return db
    .select({ code: cuisines.code, nameDa: cuisines.nameDa, nameEn: cuisines.nameEn })
    .from(restaurantCuisines)
    .innerJoin(cuisines, eq(cuisines.code, restaurantCuisines.cuisineCode))
    .where(eq(restaurantCuisines.restaurantId, restaurantId))
    .orderBy(asc(cuisines.sort));
}

/** Everything a profile view needs, with the status computed at `at`. */
async function profileBundle(db: DbOrTx, restaurant: Restaurant, at: Date, specialDays: number) {
  const today = toCopenhagenParts(at).date;
  // Yesterday's special hours can still be running after midnight; status looks 8 days ahead.
  const { weekly, specials, specialRows } = await loadHours(
    db,
    restaurant.id,
    addDays(today, -1),
    addDays(today, Math.max(specialDays, 8)),
  );
  const logos = await attachedMedia(db, 'restaurant_logo', [restaurant.id]);
  const covers = await attachedMedia(db, 'restaurant_cover', [restaurant.id]);
  const ratings = await ratingsFor(db, [restaurant.id]);
  return {
    restaurant,
    logo: logos.get(restaurant.id) ?? null,
    cover: covers.get(restaurant.id) ?? null,
    /** F23: null below 5 reviews in the last 12 months. */
    rating: ratings.get(restaurant.id) ?? null,
    cuisines: await cuisinesOf(db, restaurant.id),
    weekly,
    specialHours: specialRows.filter(
      (s) => s.date >= today && s.date <= addDays(today, specialDays),
    ),
    // F10: delivery only counts as offered when at least one zone is active.
    status: computeStatus(
      {
        ...restaurant,
        deliveryEnabled:
          restaurant.deliveryEnabled && (await activeZoneCount(db, restaurant.id)) > 0,
      },
      weekly,
      specials,
      at,
    ),
  };
}

export type RestaurantProfile = Awaited<ReturnType<typeof profileBundle>>;

/**
 * Clears expired busy pauses (F06 §7). The status is computed lazily anyway; this job exists so a
 * "resumed" event (cache bust, socket) is sent when a pause ends.
 */
export async function runAutoResume(db: Db, now = new Date()): Promise<number> {
  return db.transaction(async (tx) => {
    const resumed = await tx
      .update(restaurants)
      .set({ pausedUntil: null, pauseReason: null })
      .where(and(isNotNull(restaurants.pausedUntil), lte(restaurants.pausedUntil, now)))
      .returning({
        id: restaurants.id,
        merchantId: restaurants.merchantId,
        slug: restaurants.slug,
      });
    for (const r of resumed) await emit(tx, RESTAURANT_EVENTS.resumed, r, { automatic: true });
    return resumed.length;
  });
}

export function createRestaurantProfileService({ db, access }: { db: Db; access: AccessService }) {
  async function lockForTenant(tx: DbOrTx, tenant: RestaurantTenantContext) {
    const [restaurant] = await tx
      .select()
      .from(restaurants)
      .where(
        and(eq(restaurants.id, tenant.restaurantId), eq(restaurants.merchantId, tenant.merchantId)),
      )
      .limit(1)
      .for('update');
    if (!restaurant) throw Errors.notFound('Restaurant');
    return restaurant;
  }

  async function getForTenant(tenant: RestaurantTenantContext) {
    const restaurant = await restaurantsRepository.getForTenant(db, tenant);
    if (!restaurant) throw Errors.notFound('Restaurant');
    return restaurant;
  }

  const audit = (
    tx: DbOrTx,
    ctx: AuditContext,
    r: Restaurant,
    action: string,
    before: Record<string, unknown> | null,
    after: Record<string, unknown> | null,
    extra: { reason?: string | null; metadata?: Record<string, unknown> } = {},
  ) =>
    recordAudit(tx, ctx, {
      action,
      entity: 'restaurant',
      entityId: r.id,
      merchantId: r.merchantId,
      restaurantId: r.id,
      before,
      after,
      ...extra,
    });

  async function update(
    tenant: RestaurantTenantContext,
    input: UpdateRestaurantBody,
    ctx: AuditContext,
  ): Promise<Restaurant> {
    const patch: Partial<typeof restaurants.$inferInsert> = {};
    if (input.name !== undefined) patch.name = input.name;
    if (input.descriptionDa !== undefined) patch.descriptionDa = input.descriptionDa;
    if (input.descriptionEn !== undefined) patch.descriptionEn = input.descriptionEn;
    if (input.phone !== undefined) {
      if (input.phone === null) patch.phone = null;
      else {
        const phone = normalizeBusinessPhone(input.phone);
        if (!phone) throw new AppError('PHONE_INVALID', 400, 'Phone number is not valid');
        patch.phone = phone;
      }
    }
    if (input.address !== undefined) {
      patch.addressStreet = input.address?.street ?? null;
      patch.addressPostcode = input.address?.postcode ?? null;
      patch.addressCity = input.address?.city ?? null;
    }
    if (input.location !== undefined) patch.location = input.location;
    if (input.deliveryEnabled !== undefined) patch.deliveryEnabled = input.deliveryEnabled;
    if (input.pickupEnabled !== undefined) patch.pickupEnabled = input.pickupEnabled;
    if (input.lastOrderMinutes !== undefined) patch.lastOrderMinutes = input.lastOrderMinutes;
    if (input.acceptScheduledWhenPaused !== undefined) {
      patch.acceptScheduledWhenPaused = input.acceptScheduledWhenPaused;
    }

    if (input.cuisines?.length) {
      const known = await db
        .select({ code: cuisines.code })
        .from(cuisines)
        .where(inArray(cuisines.code, input.cuisines));
      const unknown = input.cuisines.filter((c) => !known.some((k) => k.code === c));
      if (unknown.length > 0) {
        throw new AppError('UNKNOWN_CUISINE', 400, 'Unknown cuisine', { cuisines: unknown });
      }
    }

    for (let attempt = 0; ; attempt++) {
      try {
        const result = await db.transaction(async (tx) => {
          const current = await lockForTenant(tx, tenant);
          if (current.status === 'suspended') {
            throw new AppError('RESTAURANT_SUSPENDED', 409, 'The restaurant is suspended');
          }
          const next = { ...current, ...patch };
          if (current.status !== 'draft') {
            // A live restaurant must stay orderable and findable.
            if (!next.deliveryEnabled && !next.pickupEnabled) {
              throw new AppError('NO_SERVICE_ENABLED', 409, 'Enable delivery or pickup');
            }
            if (!next.addressStreet || !next.location) {
              throw new AppError(
                'ADDRESS_REQUIRED',
                409,
                'A live restaurant needs an address and pin',
              );
            }
            // F10: delivery-only needs an active zone (turning pickup off, or delivery on).
            if (
              (patch.pickupEnabled === false || patch.deliveryEnabled === true) &&
              next.deliveryEnabled &&
              !next.pickupEnabled &&
              (await activeZoneCount(tx, current.id)) === 0
            ) {
              throw ZoneErrors.lastZone();
            }
          }
          // F09 fills geocoded_location; until then the pin is only checked against Denmark's bounds.
          if (patch.location && current.geocodedLocation) {
            const distance = distanceMeters(patch.location, current.geocodedLocation);
            if (distance > PIN_MAX_DISTANCE_M) {
              throw new AppError('PIN_TOO_FAR', 400, 'The pin is too far from the address', {
                maxMeters: PIN_MAX_DISTANCE_M,
                meters: Math.round(distance),
              });
            }
          }
          // The slug follows name + city while the restaurant is a draft; it is frozen once live
          // (links and SEO). Admins can change it later (F21).
          if (
            current.status === 'draft' &&
            (patch.name !== undefined || patch.addressCity !== undefined)
          ) {
            const source = [next.name, next.addressCity].filter(Boolean).join(' ');
            patch.slug = await uniqueRestaurantSlug(tx, source, current.id);
          }

          let updated = current;
          if (Object.keys(patch).length > 0) {
            [updated] = (await tx
              .update(restaurants)
              .set(patch)
              .where(eq(restaurants.id, current.id))
              .returning()) as [Restaurant];
          }
          // F10 §9: radius zones follow the pin; polygon zones are flagged for review.
          const zonesMoved =
            patch.location && JSON.stringify(current.location) !== JSON.stringify(updated.location)
              ? await recomputeZonesForLocation(tx, current.id, updated.location!)
              : null;
          let cuisineChange: { before: string[]; after: string[] } | null = null;
          if (input.cuisines !== undefined) {
            const before = (
              await tx
                .select({ code: restaurantCuisines.cuisineCode })
                .from(restaurantCuisines)
                .where(eq(restaurantCuisines.restaurantId, current.id))
            )
              .map((c) => c.code)
              .sort();
            const after = [...input.cuisines].sort();
            if (before.join() !== after.join()) {
              await tx
                .delete(restaurantCuisines)
                .where(eq(restaurantCuisines.restaurantId, current.id));
              if (after.length > 0) {
                await tx
                  .insert(restaurantCuisines)
                  .values(after.map((cuisineCode) => ({ restaurantId: current.id, cuisineCode })));
              }
              cuisineChange = { before, after };
            }
          }

          const fields = (Object.keys(patch) as (keyof Restaurant)[]).filter(
            (f) => JSON.stringify(current[f]) !== JSON.stringify(updated[f]),
          );
          // Logo and cover (F07): ready uploads of this restaurant, attached on the media row.
          const imageChanges: Record<string, { before: string | null; after: string | null }> = {};
          for (const [field, type] of IMAGE_FIELDS) {
            const value = input[field];
            if (value === undefined) continue;
            const [attached] = await tx
              .select({ id: media.id })
              .from(media)
              .where(and(eq(media.attachedToType, type), eq(media.attachedToId, current.id)));
            const previous = attached?.id ?? null;
            if (previous === value) continue;
            if (value === null) {
              if (type === 'restaurant_logo' && current.status !== 'draft') {
                throw new AppError('LOGO_REQUIRED', 409, 'A live restaurant needs a logo');
              }
              await detachMedia(tx, type, current.id);
            } else {
              await attachMedia(tx, {
                mediaId: value,
                restaurantId: current.id,
                type,
                entityId: current.id,
              });
            }
            imageChanges[field] = { before: previous, after: value };
          }

          if (fields.length === 0 && !cuisineChange && Object.keys(imageChanges).length === 0) {
            return { updated, renamed: false };
          }
          const before: Record<string, unknown> = Object.fromEntries(
            fields.map((f) => [f, current[f]]),
          );
          const after: Record<string, unknown> = Object.fromEntries(
            fields.map((f) => [f, updated[f]]),
          );
          if (cuisineChange) {
            before.cuisines = cuisineChange.before;
            after.cuisines = cuisineChange.after;
          }
          for (const [field, change] of Object.entries(imageChanges)) {
            before[field] = change.before;
            after[field] = change.after;
          }
          if (zonesMoved) after.zones = zonesMoved;
          await audit(tx, ctx, current, 'restaurant.updated', before, after);
          await emit(tx, RESTAURANT_EVENTS.updated, updated, { previousSlug: current.slug });
          return {
            updated,
            renamed: updated.name !== current.name || updated.slug !== current.slug,
          };
        });
        // The access cache holds restaurant names and slugs.
        if (result.renamed) await access.invalidateMerchant(tenant.merchantId);
        return result.updated;
      } catch (err) {
        if (getPgConstraint(err) === 'restaurants_slug_uq' && attempt < 3) continue;
        throw err;
      }
    }
  }

  async function putHours(
    tenant: RestaurantTenantContext,
    input: OpeningHoursBody,
    ctx: AuditContext,
  ) {
    try {
      validateWeekly(input.intervals);
    } catch (err) {
      toHoursError(err);
    }
    return db.transaction(async (tx) => {
      const current = await lockForTenant(tx, tenant);
      if (input.intervals.length === 0 && current.status !== 'draft') {
        throw new AppError(
          'OPENING_HOURS_REQUIRED',
          409,
          'A live restaurant needs opening hours; pause it or add a closed day instead',
        );
      }
      const before = await tx
        .delete(openingHours)
        .where(eq(openingHours.restaurantId, current.id))
        .returning();
      const rows =
        input.intervals.length > 0
          ? await tx
              .insert(openingHours)
              .values(input.intervals.map((i) => ({ ...i, restaurantId: current.id })))
              .returning()
          : [];
      const describe = (list: typeof rows) =>
        list
          .map(weeklyRow)
          .map((r) => `${r.weekday} ${r.service} ${r.opensAt}-${r.closesAt}`)
          .sort();
      await audit(
        tx,
        ctx,
        current,
        'restaurant.hours_updated',
        { hours: describe(before) },
        {
          hours: describe(rows),
        },
      );
      await emit(tx, RESTAURANT_EVENTS.updated, current);
      return rows
        .map(weeklyRow)
        .sort((a, b) => a.weekday - b.weekday || a.opensAt.localeCompare(b.opensAt));
    });
  }

  async function listSpecial(tenant: RestaurantTenantContext) {
    await getForTenant(tenant);
    const today = toCopenhagenParts(new Date()).date;
    return db
      .select()
      .from(specialHours)
      .where(and(eq(specialHours.restaurantId, tenant.restaurantId), gte(specialHours.date, today)))
      .orderBy(asc(specialHours.date), asc(specialHours.opensAt));
  }

  async function createSpecial(
    tenant: RestaurantTenantContext,
    input: SpecialHoursBody,
    ctx: AuditContext,
  ) {
    const today = toCopenhagenParts(new Date()).date;
    if (input.date < today || input.date > addDays(today, SPECIAL_HOURS_MAX_DAYS_AHEAD)) {
      throw new AppError('INVALID_DATE', 400, 'The date must be today or within the next year');
    }
    return db.transaction(async (tx) => {
      const current = await lockForTenant(tx, tenant);
      const sameDay = await tx
        .select()
        .from(specialHours)
        .where(and(eq(specialHours.restaurantId, current.id), eq(specialHours.date, input.date)));
      const entry: SpecialEntry = {
        date: input.date,
        service: input.service,
        closed: input.closed,
        opensAt: input.opensAt ?? null,
        closesAt: input.closesAt ?? null,
      };
      try {
        validateSpecialDate([...sameDay.map(specialEntry), entry]);
      } catch (err) {
        toHoursError(err);
      }
      const [row] = await tx
        .insert(specialHours)
        .values({ restaurantId: current.id, ...entry, note: input.note ?? null })
        .returning();
      await audit(tx, ctx, current, 'restaurant.special_hours_added', null, {
        date: row!.date,
        service: row!.service,
        closed: row!.closed,
        opensAt: row!.opensAt,
        closesAt: row!.closesAt,
      });
      await emit(tx, RESTAURANT_EVENTS.updated, current);
      return row!;
    });
  }

  async function deleteSpecial(
    tenant: RestaurantTenantContext,
    specialHoursId: string,
    ctx: AuditContext,
  ) {
    await db.transaction(async (tx) => {
      const current = await lockForTenant(tx, tenant);
      const [row] = await tx
        .delete(specialHours)
        .where(and(eq(specialHours.id, specialHoursId), eq(specialHours.restaurantId, current.id)))
        .returning();
      if (!row) throw Errors.notFound('Special hours');
      await audit(
        tx,
        ctx,
        current,
        'restaurant.special_hours_removed',
        {
          date: row.date,
          service: row.service,
          closed: row.closed,
          opensAt: row.opensAt,
          closesAt: row.closesAt,
        },
        null,
      );
      await emit(tx, RESTAURANT_EVENTS.updated, current);
    });
  }

  async function pause(tenant: RestaurantTenantContext, input: PauseBody, ctx: AuditContext) {
    const now = new Date();
    const until = input.until
      ? new Date(input.until)
      : new Date(now.getTime() + input.minutes! * 60_000);
    const minutes = (until.getTime() - now.getTime()) / 60_000;
    if (minutes < 1 || minutes > 720) {
      throw new AppError('INVALID_PAUSE', 400, 'A pause must end within the next 12 hours');
    }
    return db.transaction(async (tx) => {
      const current = await lockForTenant(tx, tenant);
      if (current.status !== 'live') {
        throw new AppError('RESTAURANT_NOT_LIVE', 409, 'Only a live restaurant can be paused', {
          status: current.status,
        });
      }
      const [updated] = await tx
        .update(restaurants)
        .set({ pausedUntil: until, pauseReason: input.reason ?? null })
        .where(eq(restaurants.id, current.id))
        .returning();
      await audit(
        tx,
        ctx,
        current,
        'restaurant.paused',
        { pausedUntil: current.pausedUntil },
        { pausedUntil: until },
        { reason: input.reason ?? null },
      );
      await emit(tx, RESTAURANT_EVENTS.paused, updated!, { pausedUntil: until.toISOString() });
      return updated!;
    });
  }

  /**
   * Ends a busy pause. A restaurant in status "paused" (D7 terminal grace, reinstatement) goes live
   * again only if every go-live check passes.
   */
  async function resume(tenant: RestaurantTenantContext, ctx: AuditContext) {
    const result = await db.transaction(async (tx) => {
      const current = await lockForTenant(tx, tenant);
      if (current.status === 'draft' || current.status === 'suspended') {
        throw new AppError('RESTAURANT_NOT_LIVE', 409, 'The restaurant is not live', {
          status: current.status,
        });
      }
      const timedPause = current.pausedUntil !== null && current.pausedUntil > new Date();
      if (current.status === 'live' && !timedPause) {
        if (current.pausedUntil) {
          await tx
            .update(restaurants)
            .set({ pausedUntil: null, pauseReason: null })
            .where(eq(restaurants.id, current.id));
        }
        return {
          restaurant: { ...current, pausedUntil: null, pauseReason: null },
          statusChanged: false,
        };
      }
      if (current.status === 'paused') {
        const blockers = await goLiveBlockers(tx, current);
        if (blockers.length > 0) {
          throw new AppError('GO_LIVE_BLOCKED', 409, 'The restaurant cannot go live yet', {
            blockers,
          });
        }
      }
      const [updated] = await tx
        .update(restaurants)
        .set({ status: 'live', pausedUntil: null, pauseReason: null })
        .where(eq(restaurants.id, current.id))
        .returning();
      await audit(
        tx,
        ctx,
        current,
        'restaurant.resumed',
        { status: current.status, pausedUntil: current.pausedUntil },
        { status: 'live', pausedUntil: null },
      );
      await emit(tx, RESTAURANT_EVENTS.resumed, updated!);
      return { restaurant: updated!, statusChanged: current.status !== 'live' };
    });
    if (result.statusChanged) await access.invalidateMerchant(tenant.merchantId);
    return result.restaurant;
  }

  async function setPrepTime(tenant: RestaurantTenantContext, minutes: number, ctx: AuditContext) {
    return db.transaction(async (tx) => {
      const current = await lockForTenant(tx, tenant);
      if (current.currentPrepMinutes === minutes) return current;
      const [updated] = await tx
        .update(restaurants)
        .set({ currentPrepMinutes: minutes })
        .where(eq(restaurants.id, current.id))
        .returning();
      await audit(
        tx,
        ctx,
        current,
        'restaurant.prep_time_changed',
        { currentPrepMinutes: current.currentPrepMinutes },
        { currentPrepMinutes: minutes },
      );
      await emit(tx, RESTAURANT_EVENTS.updated, updated!);
      return updated!;
    });
  }

  return {
    async getProfile(tenant: RestaurantTenantContext, at = new Date()) {
      return profileBundle(db, await getForTenant(tenant), at, SPECIAL_HOURS_MAX_DAYS_AHEAD);
    },
    update,
    async getHours(tenant: RestaurantTenantContext) {
      await getForTenant(tenant);
      const today = toCopenhagenParts(new Date()).date;
      return (await loadHours(db, tenant.restaurantId, today, today)).weekly;
    },
    putHours,
    listSpecial,
    createSpecial,
    deleteSpecial,
    pause,
    resume,
    setPrepTime,

    /** Public profile by slug: live and paused restaurants only (others are 404). */
    async publicBySlug(slug: string, at = new Date()): Promise<RestaurantProfile | null> {
      const [restaurant] = await db
        .select()
        .from(restaurants)
        .where(
          and(
            eq(restaurants.slug, slug.toLowerCase()),
            or(...VISIBLE_STATUSES.map((s) => eq(restaurants.status, s))),
          ),
        )
        .limit(1);
      if (!restaurant) return null;
      return profileBundle(db, restaurant, at, PUBLIC_SPECIAL_HOURS_DAYS);
    },

    async listCuisines() {
      const rows = await db
        .select({
          id: cuisines.id,
          code: cuisines.code,
          nameDa: cuisines.nameDa,
          nameEn: cuisines.nameEn,
        })
        .from(cuisines)
        .orderBy(asc(cuisines.sort), asc(sql`${cuisines.nameDa}`));
      const images = await attachedMedia(
        db,
        'cuisine',
        rows.map((c) => c.id),
      );
      return rows.map(({ id, ...c }) => ({ ...c, image: images.get(id) ?? null }));
    },
  };
}

export type RestaurantProfileService = ReturnType<typeof createRestaurantProfileService>;

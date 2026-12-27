import { and, eq, like, ne, or } from 'drizzle-orm';
import type { Db } from '../config/db.js';
import type { RestaurantTenantContext, TenantContext } from '../middlewares/tenant.js';
import { openingHours } from '../models/hours.js';
import { media } from '../models/media.js';
import { hasPublishableItem } from './menu.service.js';
import { activeZoneCount } from './zone.service.js';
import { merchants, restaurants, type Restaurant } from '../models/merchants.js';
import { posDevices } from '../models/onboarding.js';
import type { DbOrTx } from '../repositories/users.repository.js';
import { AppError, Errors, getPgConstraint } from '../utils/errors.js';
import { slugify } from '../utils/slug.js';
import type { AccessService } from './access.service.js';
import { recordAudit, type AuditContext } from './audit.service.js';

/** Why a restaurant cannot go live yet (shown as a checklist in the merchant app). */
export type GoLiveBlocker =
  | 'RESTAURANT_SUSPENDED'
  | 'MERCHANT_NOT_VERIFIED'
  | 'NO_VERIFIED_POS'
  // Added by later features:
  | 'NO_OPENING_HOURS' // F06
  | 'NO_ADDRESS' // F06: address and map pin
  | 'NO_SERVICE_ENABLED' // F06: neither delivery nor pickup
  | 'NO_LOGO' // F07
  | 'NO_MENU_ITEMS' // F08: ≥1 available item with declared allergens
  | 'NO_DELIVERY_ZONE_OR_PICKUP'; // F10

type GoLiveCheck = (db: DbOrTx, restaurant: Restaurant) => Promise<GoLiveBlocker | null>;

/**
 * F05 §3: a restaurant can go live only if its merchant is verified and has a verified terminal.
 * F06/F08/F10 append their checks (hours, menu, delivery zone or pickup) to this list.
 */
export const GO_LIVE_CHECKS: GoLiveCheck[] = [
  async (_db, restaurant) => (restaurant.status === 'suspended' ? 'RESTAURANT_SUSPENDED' : null),
  async (db, restaurant) => {
    const [merchant] = await db
      .select({ status: merchants.status })
      .from(merchants)
      .where(eq(merchants.id, restaurant.merchantId))
      .limit(1);
    return merchant?.status === 'verified' ? null : 'MERCHANT_NOT_VERIFIED';
  },
  async (db, restaurant) => {
    const [device] = await db
      .select({ id: posDevices.id })
      .from(posDevices)
      .where(
        and(eq(posDevices.merchantId, restaurant.merchantId), eq(posDevices.status, 'verified')),
      )
      .limit(1);
    return device ? null : 'NO_VERIFIED_POS';
  },
  // F06
  async (db, restaurant) => {
    const [interval] = await db
      .select({ id: openingHours.id })
      .from(openingHours)
      .where(eq(openingHours.restaurantId, restaurant.id))
      .limit(1);
    return interval ? null : 'NO_OPENING_HOURS';
  },
  async (_db, r) =>
    r.addressStreet && r.addressPostcode && r.addressCity && r.location ? null : 'NO_ADDRESS',
  async (_db, r) => (r.deliveryEnabled || r.pickupEnabled ? null : 'NO_SERVICE_ENABLED'),
  // F10: delivery-only restaurants need somewhere to deliver to.
  async (db, r) =>
    !r.deliveryEnabled || r.pickupEnabled || (await activeZoneCount(db, r.id)) > 0
      ? null
      : 'NO_DELIVERY_ZONE_OR_PICKUP',
  // F07
  async (db, restaurant) => {
    const [logo] = await db
      .select({ id: media.id })
      .from(media)
      .where(
        and(
          eq(media.attachedToType, 'restaurant_logo'),
          eq(media.attachedToId, restaurant.id),
          eq(media.status, 'ready'),
        ),
      )
      .limit(1);
    return logo ? null : 'NO_LOGO';
  },
  // F08
  async (db, restaurant) =>
    (await hasPublishableItem(db, restaurant.id)) ? null : 'NO_MENU_ITEMS',
];

export async function goLiveBlockers(db: DbOrTx, restaurant: Restaurant): Promise<GoLiveBlocker[]> {
  const results: (GoLiveBlocker | null)[] = [];
  for (const check of GO_LIVE_CHECKS) results.push(await check(db, restaurant));
  return results.filter((r): r is GoLiveBlocker => r !== null);
}

/**
 * A free slug for `source` (name, or name + city): `pizza-roma-aarhus-c`, `-2`, `-3`, …
 * `excludeId` lets a restaurant keep (or re-take) its own slug.
 */
export async function uniqueRestaurantSlug(
  tx: DbOrTx,
  source: string,
  excludeId?: string,
): Promise<string> {
  const base = slugify(source);
  const conditions = [or(eq(restaurants.slug, base), like(restaurants.slug, `${base}-%`))];
  if (excludeId) conditions.push(ne(restaurants.id, excludeId));
  const taken = new Set(
    (
      await tx
        .select({ slug: restaurants.slug })
        .from(restaurants)
        .where(and(...conditions))
    ).map((r) => r.slug),
  );
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) if (!taken.has(`${base}-${i}`)) return `${base}-${i}`;
}

export function createRestaurantSetupService({ db, access }: { db: Db; access: AccessService }) {
  async function loadForTenant(tx: DbOrTx, tenant: RestaurantTenantContext) {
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

  return {
    /** Owners of a verified merchant create restaurants (as drafts). */
    async create(tenant: TenantContext, input: { name: string }, ctx: AuditContext) {
      let restaurant: Restaurant;
      for (let attempt = 0; ; attempt++) {
        try {
          restaurant = await db.transaction(async (tx) => {
            const [merchant] = await tx
              .select({ status: merchants.status })
              .from(merchants)
              .where(eq(merchants.id, tenant.merchantId))
              .limit(1);
            if (merchant?.status !== 'verified') {
              throw new AppError(
                'MERCHANT_NOT_VERIFIED',
                403,
                'Restaurants can be created once your application is approved',
              );
            }
            const [row] = await tx
              .insert(restaurants)
              .values({
                merchantId: tenant.merchantId,
                name: input.name.trim(),
                slug: await uniqueRestaurantSlug(tx, input.name),
              })
              .returning();
            await recordAudit(tx, ctx, {
              action: 'restaurant.created',
              entity: 'restaurant',
              entityId: row!.id,
              merchantId: tenant.merchantId,
              restaurantId: row!.id,
              after: { name: row!.name, slug: row!.slug, status: row!.status },
            });
            return row!;
          });
          break;
        } catch (err) {
          // Two restaurants with the same name created at once: retry with the next free slug.
          if (getPgConstraint(err) === 'restaurants_slug_uq' && attempt < 3) continue;
          throw err;
        }
      }
      // Owners see every restaurant of the merchant: refresh their access.
      await access.invalidateMerchant(tenant.merchantId);
      return restaurant;
    },

    async goLiveCheck(tenant: RestaurantTenantContext) {
      const restaurant = await loadForTenant(db, tenant);
      const blockers = await goLiveBlockers(db, restaurant);
      return { status: restaurant.status, canGoLive: blockers.length === 0, blockers };
    },

    async goLive(tenant: RestaurantTenantContext, ctx: AuditContext) {
      const restaurant = await db.transaction(async (tx) => {
        const current = await loadForTenant(tx, tenant);
        if (current.status === 'live') return current;
        const blockers = await goLiveBlockers(tx, current);
        if (blockers.length > 0) {
          throw new AppError('GO_LIVE_BLOCKED', 409, 'The restaurant cannot go live yet', {
            blockers,
          });
        }
        const [updated] = await tx
          .update(restaurants)
          .set({ status: 'live' })
          .where(eq(restaurants.id, current.id))
          .returning();
        await recordAudit(tx, ctx, {
          action: 'restaurant.went_live',
          entity: 'restaurant',
          entityId: current.id,
          merchantId: current.merchantId,
          restaurantId: current.id,
          before: { status: current.status },
          after: { status: 'live' },
        });
        return updated!;
      });
      await access.invalidateMerchant(tenant.merchantId);
      return restaurant;
    },
  };
}

export type RestaurantSetupService = ReturnType<typeof createRestaurantSetupService>;

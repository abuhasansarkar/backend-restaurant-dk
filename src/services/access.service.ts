import { and, asc, eq, inArray } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import type { Db } from '../config/db.js';
import { logger } from '../config/logger.js';
import {
  merchantMemberships,
  merchants,
  membershipRestaurantRoles,
  restaurants,
  type MerchantStatus,
  type RestaurantStatus,
  type StaffRole,
} from '../models/merchants.js';
import { users } from '../models/users.js';
import type { DbOrTx } from '../repositories/users.repository.js';

/** A role in one restaurant. `owner` is implied for every restaurant of the owner's merchant. */
export type TenantRole = StaffRole | 'owner';

export interface RestaurantAccess {
  id: string;
  name: string;
  slug: string;
  status: RestaurantStatus;
  roles: TenantRole[];
}

/** Everything authorization needs to know about a staff user. Cached (F03 §5). */
export interface MerchantAccess {
  userId: string;
  membershipId: string;
  merchantId: string;
  merchantName: string;
  merchantStatus: MerchantStatus;
  isOwner: boolean;
  restaurants: RestaurantAccess[];
}

export const ACCESS_CACHE_TTL_SECONDS = 60;
const VERSION_TTL_SECONDS = 24 * 3600;

const versionKey = (userId: string) => `access:ver:${userId}`;
const cacheKey = (userId: string, version: string) => `access:${version}:${userId}`;

/** Reads a user's merchant access from the database (the source of truth). */
export async function loadMerchantAccess(
  db: DbOrTx,
  userId: string,
): Promise<MerchantAccess | null> {
  const [membership] = await db
    .select({
      membershipId: merchantMemberships.id,
      merchantId: merchants.id,
      merchantName: merchants.legalName,
      merchantStatus: merchants.status,
      isOwner: merchantMemberships.isOwner,
    })
    .from(merchantMemberships)
    .innerJoin(merchants, eq(merchants.id, merchantMemberships.merchantId))
    .innerJoin(users, eq(users.id, merchantMemberships.userId))
    .where(
      and(
        eq(merchantMemberships.userId, userId),
        eq(merchantMemberships.status, 'active'),
        eq(users.status, 'active'),
      ),
    )
    .limit(1);
  if (!membership) return null;

  const roleRows = await db
    .select({
      restaurantId: membershipRestaurantRoles.restaurantId,
      role: membershipRestaurantRoles.role,
    })
    .from(membershipRestaurantRoles)
    .where(eq(membershipRestaurantRoles.membershipId, membership.membershipId));

  const rolesByRestaurant = new Map<string, TenantRole[]>();
  for (const row of roleRows) {
    rolesByRestaurant.set(row.restaurantId, [
      ...(rolesByRestaurant.get(row.restaurantId) ?? []),
      row.role,
    ]);
  }

  const restaurantFilter = membership.isOwner
    ? eq(restaurants.merchantId, membership.merchantId)
    : rolesByRestaurant.size > 0
      ? and(
          eq(restaurants.merchantId, membership.merchantId),
          inArray(restaurants.id, [...rolesByRestaurant.keys()]),
        )
      : undefined;

  const rows = restaurantFilter
    ? await db
        .select({
          id: restaurants.id,
          name: restaurants.name,
          slug: restaurants.slug,
          status: restaurants.status,
        })
        .from(restaurants)
        .where(restaurantFilter)
        .orderBy(asc(restaurants.name))
    : [];

  return {
    userId,
    ...membership,
    restaurants: rows.map((r) => {
      const roles = rolesByRestaurant.get(r.id) ?? [];
      return { ...r, roles: membership.isOwner ? ['owner' as const, ...roles] : roles };
    }),
  };
}

/**
 * Cached merchant access. Each user has a version counter; changing a membership bumps it, so the
 * next request reads fresh data (F03: "takes effect within one request"). A request that loaded old
 * data before the bump writes it under the old version, where nobody reads it.
 * If Redis is unavailable we fall back to the database: never to stale or missing permissions.
 */
export function createAccessService({ db, redis }: { db: Db; redis: Redis }) {
  async function get(userId: string): Promise<MerchantAccess | null> {
    let version: string | null;
    try {
      version = (await redis.get(versionKey(userId))) ?? '0';
      const cached = await redis.get(cacheKey(userId, version));
      if (cached !== null) return JSON.parse(cached) as MerchantAccess | null;
    } catch (err) {
      logger.warn({ err }, 'Access cache unavailable, reading from the database');
      version = null;
    }

    const access = await loadMerchantAccess(db, userId);
    if (version !== null) {
      try {
        await redis.set(
          cacheKey(userId, version),
          JSON.stringify(access),
          'EX',
          ACCESS_CACHE_TTL_SECONDS,
        );
      } catch (err) {
        logger.warn({ err }, 'Could not cache access');
      }
    }
    return access;
  }

  /** Call after the transaction that changed a user's memberships or roles has committed. */
  async function invalidateUsers(userIds: readonly string[]): Promise<void> {
    if (userIds.length === 0) return;
    try {
      const pipeline = redis.multi();
      for (const id of new Set(userIds)) {
        pipeline.incr(versionKey(id)).expire(versionKey(id), VERSION_TTL_SECONDS);
      }
      await pipeline.exec();
    } catch (err) {
      // Worst case the old permissions live until the cache entry expires (60 s).
      logger.error({ err, userIds }, 'Could not invalidate the access cache');
    }
  }

  /**
   * For changes that affect every member of a merchant: merchant status, a restaurant created or
   * deleted (owners see all restaurants). F05/F06 call this after such changes.
   */
  async function invalidateMerchant(merchantId: string): Promise<void> {
    const members = await db
      .select({ userId: merchantMemberships.userId })
      .from(merchantMemberships)
      .where(eq(merchantMemberships.merchantId, merchantId));
    await invalidateUsers(members.map((m) => m.userId));
  }

  return { get, invalidateUsers, invalidateMerchant };
}

export type AccessService = ReturnType<typeof createAccessService>;

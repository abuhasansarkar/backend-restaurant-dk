import { and, asc, count, eq, inArray, isNull, notInArray, or, sql } from 'drizzle-orm';
import type { Db } from '../config/db.js';
import {
  COUPON_EVENTS,
  MAX_COUPONS_PER_RESTAURANT,
  NOT_AN_ORDER_STATUSES,
  type CouponSnapshot,
} from '../config/coupons.js';
import { couponRedemptions, coupons, type Coupon } from '../models/coupons.js';
import { checkouts, restaurantOrders } from '../models/orders.js';
import { restaurants } from '../models/merchants.js';
import type { DbOrTx } from '../repositories/users.repository.js';
import { sha256 } from '../utils/crypto.js';
import { AppError, Errors, getPgCodeAndConstraint } from '../utils/errors.js';
import type { CreateCouponBody, UpdateCouponBody } from '../validators/coupon.validators.js';
import { recordAudit, type AuditContext } from './audit.service.js';
import { enqueueEvent } from './outbox.service.js';

/*
 * Restaurant coupons (F27). A coupon takes money off one restaurant's food subtotal; the
 * restaurant funds it (no platform money, commission stays 0). Checkout re-checks every rule
 * with the coupon row locked, so parallel checkouts cannot pass a usage limit.
 */

export type CouponErrorCode =
  | 'COUPON_NOT_FOUND'
  | 'COUPON_INACTIVE'
  | 'COUPON_EXPIRED'
  | 'COUPON_NOT_STARTED'
  | 'COUPON_MIN_ORDER_NOT_MET'
  | 'COUPON_USAGE_LIMIT_REACHED'
  | 'COUPON_CUSTOMER_LIMIT_REACHED'
  | 'COUPON_NOT_ELIGIBLE'
  | 'COUPON_FULFILMENT_NOT_ALLOWED'
  | 'COUPON_NOT_FOR_OFFERS';

const MESSAGES: Record<CouponErrorCode, string> = {
  COUPON_NOT_FOUND: 'This restaurant has no coupon with that code',
  COUPON_INACTIVE: 'This coupon is switched off',
  COUPON_EXPIRED: 'This coupon has expired',
  COUPON_NOT_STARTED: 'This coupon is not valid yet',
  COUPON_MIN_ORDER_NOT_MET: 'The order is below the minimum for this coupon',
  COUPON_USAGE_LIMIT_REACHED: 'This coupon has been used up',
  COUPON_CUSTOMER_LIMIT_REACHED: 'You have already used this coupon',
  COUPON_NOT_ELIGIBLE: 'This coupon is for a first order at this restaurant only',
  COUPON_FULFILMENT_NOT_ALLOWED: 'This coupon is not valid for this kind of order',
  COUPON_NOT_FOR_OFFERS:
    'Items on offer do not count for this coupon, and there is too little else in the order',
};

/** A coupon problem in a checkout: 404 for an unknown code, 422 otherwise. */
export function couponError(
  code: CouponErrorCode,
  restaurantId: string,
  extra: Record<string, unknown> = {},
) {
  return new AppError(code, code === 'COUPON_NOT_FOUND' ? 404 : 422, MESSAGES[code], {
    restaurantId,
    ...extra,
  });
}

export const CouponErrors = {
  codeTaken: () =>
    new AppError('COUPON_CODE_TAKEN', 409, 'This restaurant already has a coupon with that code'),
  limit: () =>
    new AppError(
      'COUPON_LIMIT',
      409,
      `A restaurant can have at most ${MAX_COUPONS_PER_RESTAURANT} coupons`,
    ),
  locked: () =>
    new AppError(
      'COUPON_LOCKED',
      409,
      'The code and kind of discount cannot change after the coupon has been used',
    ),
  versionConflict: (version: number) =>
    new AppError('VERSION_CONFLICT', 409, 'The coupon was changed by someone else', { version }),
};

/** A rule that needs the stored coupon (PATCH merges the change into it). */
const invalid = (path: string, message: string) =>
  new AppError('VALIDATION_FAILED', 400, 'The request contains invalid fields', {
    errors: [{ path, message }],
  });

export const normalizeCouponCode = (code: string) => code.trim().toUpperCase();

/** Customers and guests alike are identified by their verified phone, hashed. */
export const couponCustomerKey = (phoneE164: string) => sha256(`coupon:${phoneE164}`);

/** Money off the food subtotal: fixed or percent (half up), capped, never above the subtotal. */
export function couponDiscountOre(
  c: Pick<Coupon, 'type' | 'amountOre' | 'percent' | 'maxDiscountOre'>,
  foodSubtotalOre: number,
): number {
  const raw =
    c.type === 'fixed' ? c.amountOre! : Math.floor((foodSubtotalOre * c.percent! * 2 + 100) / 200);
  const capped = c.maxDiscountOre !== null ? Math.min(raw, c.maxDiscountOre) : raw;
  return Math.max(0, Math.min(capped, foodSubtotalOre));
}

/**
 * The rules that need no other data, in the order customers should hear about them.
 * `foodSubtotalOre` is what the coupon counts; `offersOre` the items on offer it does not (F42).
 */
export function couponStateError(
  c: Coupon,
  o: {
    now: Date;
    fulfilment: 'delivery' | 'pickup';
    foodSubtotalOre: number;
    offersOre?: number;
  },
): CouponErrorCode | null {
  if (!c.active) return 'COUPON_INACTIVE';
  if (c.validFrom && o.now < c.validFrom) return 'COUPON_NOT_STARTED';
  if (c.validUntil && o.now >= c.validUntil) return 'COUPON_EXPIRED';
  if (c.fulfilment !== 'any' && c.fulfilment !== o.fulfilment)
    return 'COUPON_FULFILMENT_NOT_ALLOWED';
  if (c.usageLimit !== null && c.usedCount >= c.usageLimit) return 'COUPON_USAGE_LIMIT_REACHED';
  const offersOre = o.offersOre ?? 0;
  if (offersOre > 0 && o.foodSubtotalOre === 0) return 'COUPON_NOT_FOR_OFFERS';
  if (o.foodSubtotalOre < c.minSubtotalOre) {
    // Enough food, but too much of it is on offer: say so instead of "below the minimum".
    return o.foodSubtotalOre + offersOre >= c.minSubtotalOre
      ? 'COUPON_NOT_FOR_OFFERS'
      : 'COUPON_MIN_ORDER_NOT_MET';
  }
  return null;
}

export const couponSnapshot = (c: Coupon): CouponSnapshot => ({
  couponId: c.id,
  code: c.code,
  type: c.type,
  percent: c.percent,
  amountOre: c.amountOre,
  maxDiscountOre: c.maxDiscountOre,
});

/** Who is checking out, for per-customer limits and first-order coupons. */
export interface CouponCustomer {
  /** The verified phone; unknown for a guest quote before the SMS code. */
  phone: string | null;
  userId: string | null;
}

export type CouponCheck =
  { ok: true; coupon: Coupon; discountOre: number } | { ok: false; error: AppError };

/**
 * Checks a code for one restaurant group. With `lock` (placing an order) the coupon row is locked
 * until the transaction ends, so the usage counts read here cannot change under us.
 */
export async function checkCoupon(
  tx: DbOrTx,
  input: {
    restaurantId: string;
    code: string;
    fulfilment: 'delivery' | 'pickup';
    /** The food the coupon counts, and (F42) the items on offer it does not. */
    foodSubtotalOre: number;
    offersOre?: number;
    now: Date;
    customer: CouponCustomer;
    lock: boolean;
  },
): Promise<CouponCheck> {
  const fail = (code: CouponErrorCode, extra?: Record<string, unknown>) => ({
    ok: false as const,
    error: couponError(code, input.restaurantId, extra),
  });
  const q = tx
    .select()
    .from(coupons)
    .where(
      and(
        eq(coupons.restaurantId, input.restaurantId),
        eq(coupons.code, normalizeCouponCode(input.code)),
        isNull(coupons.deletedAt),
      ),
    )
    .limit(1);
  const [coupon] = input.lock ? await q.for('update') : await q;
  // F40: a reward belongs to one customer; for everyone else it does not exist.
  if (!coupon || (coupon.customerUserId && coupon.customerUserId !== input.customer.userId)) {
    return fail('COUPON_NOT_FOUND');
  }

  const state = couponStateError(coupon, input);
  if (state) {
    return fail(
      state,
      state === 'COUPON_MIN_ORDER_NOT_MET' || state === 'COUPON_NOT_FOR_OFFERS'
        ? { minSubtotalOre: coupon.minSubtotalOre }
        : {},
    );
  }

  const { phone, userId } = input.customer;
  if (coupon.perCustomerLimit !== null && phone) {
    const [used] = await tx
      .select({ n: count() })
      .from(couponRedemptions)
      .where(
        and(
          eq(couponRedemptions.couponId, coupon.id),
          eq(couponRedemptions.customerKey, couponCustomerKey(phone)),
          isNull(couponRedemptions.releasedAt),
        ),
      );
    if ((used?.n ?? 0) >= coupon.perCustomerLimit) return fail('COUPON_CUSTOMER_LIMIT_REACHED');
  }
  if (coupon.firstOrderOnly && (phone || userId)) {
    // Any order at this restaurant that was not rejected, cancelled or left unpaid.
    const who = [
      ...(phone ? [eq(checkouts.contactPhone, phone)] : []),
      ...(userId ? [eq(checkouts.customerId, userId)] : []),
    ];
    const [earlier] = await tx
      .select({ n: count() })
      .from(restaurantOrders)
      .innerJoin(checkouts, eq(checkouts.id, restaurantOrders.checkoutId))
      .where(
        and(
          eq(restaurantOrders.restaurantId, input.restaurantId),
          notInArray(restaurantOrders.status, [...NOT_AN_ORDER_STATUSES]),
          or(...who),
        ),
      );
    if ((earlier?.n ?? 0) > 0) return fail('COUPON_NOT_ELIGIBLE');
  }
  return { ok: true, coupon, discountOre: couponDiscountOre(coupon, input.foodSubtotalOre) };
}

/** Records the use by a placed order (same transaction, coupon row already locked). */
export async function redeemCoupon(
  tx: DbOrTx,
  input: {
    coupon: Coupon;
    restaurantOrderId: string;
    phone: string;
    discountOre: number;
    now: Date;
  },
) {
  await tx.insert(couponRedemptions).values({
    couponId: input.coupon.id,
    restaurantId: input.coupon.restaurantId,
    restaurantOrderId: input.restaurantOrderId,
    customerKey: couponCustomerKey(input.phone),
    discountOre: input.discountOre,
    createdAt: input.now,
  });
  await tx
    .update(coupons)
    .set({ usedCount: sql`${coupons.usedCount} + 1` })
    .where(eq(coupons.id, input.coupon.id));
}

/**
 * D17: an order that ended without being fulfilled gives its coupon use back. Idempotent: a use
 * is released once. Called in the transaction that moves the order.
 */
export async function releaseCouponUse(tx: DbOrTx, restaurantOrderId: string, now: Date) {
  const released = await tx
    .update(couponRedemptions)
    .set({ releasedAt: now })
    .where(
      and(
        eq(couponRedemptions.restaurantOrderId, restaurantOrderId),
        isNull(couponRedemptions.releasedAt),
      ),
    )
    .returning({ couponId: couponRedemptions.couponId });
  for (const r of released) {
    await tx
      .update(coupons)
      .set({ usedCount: sql`greatest(${coupons.usedCount} - 1, 0)` })
      .where(eq(coupons.id, r.couponId));
  }
  return released.length > 0;
}

// ---------- merchant management ----------

export interface CouponScope {
  restaurantId: string;
  merchantId: string;
}

/** Fields audited on every change (the code is not secret: it is printed on flyers). */
const audited = (c: Coupon) => ({
  code: c.code,
  type: c.type,
  amountOre: c.amountOre,
  percent: c.percent,
  maxDiscountOre: c.maxDiscountOre,
  minSubtotalOre: c.minSubtotalOre,
  validFrom: c.validFrom?.toISOString() ?? null,
  validUntil: c.validUntil?.toISOString() ?? null,
  usageLimit: c.usageLimit,
  perCustomerLimit: c.perCustomerLimit,
  firstOrderOnly: c.firstOrderOnly,
  fulfilment: c.fulfilment,
  active: c.active,
});

/** The restaurant's own codes; personal rewards of the stamp card (F40) are not managed here. */
const shared = isNull(coupons.customerUserId);

export function createCouponService({ db }: { db: Db }) {
  /** Locks the restaurant, runs the change, audits it and emits `coupon.changed`, atomically. */
  async function change<T extends Coupon | null>(
    scope: CouponScope,
    ctx: AuditContext,
    run: (tx: DbOrTx) => Promise<{
      result: T;
      action: string;
      entityId: string;
      before?: Record<string, unknown> | null;
      after?: Record<string, unknown> | null;
    }>,
  ): Promise<T> {
    try {
      return await db.transaction(async (tx) => {
        const [restaurant] = await tx
          .select({ id: restaurants.id })
          .from(restaurants)
          .where(
            and(
              eq(restaurants.id, scope.restaurantId),
              eq(restaurants.merchantId, scope.merchantId),
            ),
          )
          .for('update');
        if (!restaurant) throw Errors.notFound('Restaurant');
        const { result, action, entityId, before, after } = await run(tx);
        await recordAudit(tx, ctx, {
          action,
          entity: 'coupon',
          entityId,
          merchantId: scope.merchantId,
          restaurantId: scope.restaurantId,
          before: before ?? null,
          after: after ?? null,
        });
        await enqueueEvent(tx, {
          aggregate: 'restaurant',
          aggregateId: scope.restaurantId,
          eventType: COUPON_EVENTS.changed,
          payload: { restaurantId: scope.restaurantId, couponId: entityId, action },
        });
        return result;
      });
    } catch (err) {
      const { code, constraint } = getPgCodeAndConstraint(err);
      if (code === '23505' && constraint === 'coupons_restaurant_code_uq') {
        throw CouponErrors.codeTaken();
      }
      throw err;
    }
  }

  async function load(tx: DbOrTx, scope: CouponScope, id: string, lock = false) {
    const q = tx
      .select()
      .from(coupons)
      .where(
        and(
          eq(coupons.id, id),
          eq(coupons.restaurantId, scope.restaurantId),
          shared,
          isNull(coupons.deletedAt),
        ),
      )
      .limit(1);
    const [row] = lock ? await q.for('update') : await q;
    if (!row) throw Errors.notFound('Coupon');
    return row;
  }

  /** Redemptions still counting, per coupon (for the list and the edit lock). */
  async function redeemed(tx: DbOrTx, ids: string[]) {
    if (!ids.length) return new Map<string, number>();
    const rows = await tx
      .select({ couponId: couponRedemptions.couponId, n: count() })
      .from(couponRedemptions)
      .where(inArray(couponRedemptions.couponId, ids))
      .groupBy(couponRedemptions.couponId);
    return new Map(rows.map((r) => [r.couponId, Number(r.n)]));
  }

  return {
    async list(scope: CouponScope) {
      return db
        .select()
        .from(coupons)
        .where(and(eq(coupons.restaurantId, scope.restaurantId), shared, isNull(coupons.deletedAt)))
        .orderBy(asc(coupons.createdAt), asc(coupons.id));
    },

    async get(scope: CouponScope, id: string) {
      const coupon = await load(db, scope, id);
      return { coupon, timesUsed: (await redeemed(db, [id])).get(id) ?? 0 };
    },

    async create(scope: CouponScope, input: CreateCouponBody, ctx: AuditContext) {
      return change(scope, ctx, async (tx) => {
        const [{ n }] = (await tx
          .select({ n: count() })
          .from(coupons)
          .where(
            and(eq(coupons.restaurantId, scope.restaurantId), shared, isNull(coupons.deletedAt)),
          )) as [{ n: number }];
        if (n >= MAX_COUPONS_PER_RESTAURANT) throw CouponErrors.limit();
        const [row] = await tx
          .insert(coupons)
          .values({
            restaurantId: scope.restaurantId,
            code: input.code,
            type: input.type,
            amountOre: input.type === 'fixed' ? input.amountOre! : null,
            percent: input.type === 'percent' ? input.percent! : null,
            maxDiscountOre: input.type === 'percent' ? (input.maxDiscountOre ?? null) : null,
            minSubtotalOre: input.minSubtotalOre ?? 0,
            validFrom: input.validFrom ?? null,
            validUntil: input.validUntil ?? null,
            usageLimit: input.usageLimit ?? null,
            perCustomerLimit: input.perCustomerLimit ?? null,
            firstOrderOnly: input.firstOrderOnly ?? false,
            fulfilment: input.fulfilment ?? 'any',
            active: input.active ?? true,
            createdBy: ctx.actorUserId ?? null,
          })
          .returning();
        return { result: row!, action: 'coupon.created', entityId: row!.id, after: audited(row!) };
      });
    },

    async update(scope: CouponScope, id: string, input: UpdateCouponBody, ctx: AuditContext) {
      return change(scope, ctx, async (tx) => {
        const before = await load(tx, scope, id, true);
        if (input.version !== before.version) throw CouponErrors.versionConflict(before.version);
        const type = input.type ?? before.type;
        const used = ((await redeemed(tx, [id])).get(id) ?? 0) > 0;
        if (
          used &&
          ((input.code !== undefined && input.code !== before.code) || type !== before.type)
        ) {
          throw CouponErrors.locked();
        }
        const next = {
          code: input.code ?? before.code,
          type,
          amountOre:
            type === 'fixed'
              ? (input.amountOre ?? (before.type === 'fixed' ? before.amountOre : null))
              : null,
          percent:
            type === 'percent'
              ? (input.percent ?? (before.type === 'percent' ? before.percent : null))
              : null,
          maxDiscountOre:
            type === 'percent'
              ? input.maxDiscountOre !== undefined
                ? input.maxDiscountOre
                : before.maxDiscountOre
              : null,
          minSubtotalOre: input.minSubtotalOre ?? before.minSubtotalOre,
          validFrom: input.validFrom !== undefined ? input.validFrom : before.validFrom,
          validUntil: input.validUntil !== undefined ? input.validUntil : before.validUntil,
          usageLimit: input.usageLimit !== undefined ? input.usageLimit : before.usageLimit,
          perCustomerLimit:
            input.perCustomerLimit !== undefined ? input.perCustomerLimit : before.perCustomerLimit,
          firstOrderOnly: input.firstOrderOnly ?? before.firstOrderOnly,
          fulfilment: input.fulfilment ?? before.fulfilment,
        };
        // Fields of the other kind are refused, not silently dropped.
        if (type === 'fixed' && (input.percent !== undefined || input.maxDiscountOre != null)) {
          throw invalid(
            input.percent !== undefined ? 'percent' : 'maxDiscountOre',
            'only for percent coupons',
          );
        }
        if (type === 'percent' && input.amountOre !== undefined) {
          throw invalid('amountOre', 'only for fixed coupons');
        }
        if (next.type === 'fixed' ? next.amountOre === null : next.percent === null) {
          throw invalid(
            next.type === 'fixed' ? 'amountOre' : 'percent',
            `required for a ${next.type} coupon`,
          );
        }
        if (next.validFrom && next.validUntil && next.validFrom >= next.validUntil) {
          throw invalid('validUntil', 'must be after validFrom');
        }
        if (
          next.usageLimit !== null &&
          next.perCustomerLimit !== null &&
          next.perCustomerLimit > next.usageLimit
        ) {
          throw invalid('perCustomerLimit', 'cannot be above usageLimit');
        }
        if (next.usageLimit !== null && next.usageLimit < before.usedCount) {
          throw invalid('usageLimit', `already used ${before.usedCount} times`);
        }
        const [row] = await tx
          .update(coupons)
          .set({ ...next, version: sql`${coupons.version} + 1`, updatedAt: new Date() })
          .where(eq(coupons.id, id))
          .returning();
        return {
          result: row!,
          action: 'coupon.updated',
          entityId: id,
          before: audited(before),
          after: audited(row!),
        };
      });
    },

    async setActive(scope: CouponScope, id: string, active: boolean, ctx: AuditContext) {
      return change(scope, ctx, async (tx) => {
        const before = await load(tx, scope, id, true);
        const [row] = await tx
          .update(coupons)
          .set({ active, version: sql`${coupons.version} + 1`, updatedAt: new Date() })
          .where(eq(coupons.id, id))
          .returning();
        return {
          result: row!,
          action: active ? 'coupon.activated' : 'coupon.deactivated',
          entityId: id,
          before: { active: before.active },
          after: { active },
        };
      });
    },

    /** Soft delete: placed orders keep their coupon snapshot; the code can be reused. */
    async delete(scope: CouponScope, id: string, ctx: AuditContext) {
      await change(scope, ctx, async (tx) => {
        const before = await load(tx, scope, id, true);
        await tx
          .update(coupons)
          .set({ deletedAt: new Date(), active: false, updatedAt: new Date() })
          .where(eq(coupons.id, id));
        return { result: null, action: 'coupon.deleted', entityId: id, before: audited(before) };
      });
    },

    redeemed: (ids: string[]) => redeemed(db, ids),
  };
}

export type CouponService = ReturnType<typeof createCouponService>;

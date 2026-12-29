import { randomInt } from 'node:crypto';
import { and, asc, eq, gt, isNotNull, isNull, or, sql } from 'drizzle-orm';
import type { Db } from '../config/db.js';
import { LOYALTY_CODE_PREFIX, LOYALTY_EVENTS } from '../config/loyalty.js';
import { coupons, type Coupon } from '../models/coupons.js';
import {
  loyaltyCards,
  loyaltyPrograms,
  loyaltyStamps,
  type LoyaltyProgram,
} from '../models/loyalty.js';
import { restaurants } from '../models/merchants.js';
import type { RestaurantOrder } from '../models/orders.js';
import type { DbOrTx } from '../repositories/users.repository.js';
import { AppError, Errors } from '../utils/errors.js';
import type { LoyaltyProgramBody } from '../validators/loyalty.validators.js';
import { recordAudit, type AuditContext } from './audit.service.js';
import type { CouponScope } from './coupon.service.js';
import { enqueueEvent } from './outbox.service.js';

/*
 * F40: a restaurant's stamp card. Every completed order of a signed-in customer (above the
 * minimum) is one stamp; a full card becomes a personal single-use coupon that the restaurant
 * pays for, and the card starts again.
 */

const DAY = 86_400_000;
const CODE_CHARS = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const rewardCode = () =>
  LOYALTY_CODE_PREFIX +
  Array.from({ length: 8 }, () => CODE_CHARS[randomInt(CODE_CHARS.length)]).join('');

export const LoyaltyErrors = {
  versionConflict: (version: number) =>
    new AppError('VERSION_CONFLICT', 409, 'The stamp card was changed by someone else', {
      version,
    }),
};

/** The reward as a coupon of this customer; a code clash (very rare) takes another code. */
async function createReward(
  tx: DbOrTx,
  program: LoyaltyProgram,
  customerUserId: string,
  now: Date,
): Promise<Coupon> {
  for (let i = 0; i < 5; i++) {
    const [row] = await tx
      .insert(coupons)
      .values({
        restaurantId: program.restaurantId,
        code: rewardCode(),
        type: program.rewardType,
        amountOre: program.rewardAmountOre,
        percent: program.rewardPercent,
        maxDiscountOre: program.rewardMaxOre,
        validUntil: new Date(now.getTime() + program.rewardValidDays * DAY),
        usageLimit: 1,
        customerUserId,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing()
      .returning();
    if (row) return row;
  }
  throw new Error('No free reward code');
}

/** One stamp for a completed order, at most once per order. Same transaction as the completion. */
export async function stampOrder(tx: DbOrTx, order: RestaurantOrder, now: Date) {
  if (!order.customerId) return;
  const [program] = await tx
    .select()
    .from(loyaltyPrograms)
    .where(and(eq(loyaltyPrograms.restaurantId, order.restaurantId), loyaltyPrograms.active))
    .limit(1);
  if (!program || order.itemsSubtotalOre - order.discountOre < program.minOrderOre) return;
  const [stamp] = await tx
    .insert(loyaltyStamps)
    .values({
      restaurantOrderId: order.id,
      restaurantId: order.restaurantId,
      customerUserId: order.customerId,
      createdAt: now,
    })
    .onConflictDoNothing()
    .returning();
  if (!stamp) return;
  const [card] = await tx
    .insert(loyaltyCards)
    .values({ restaurantId: order.restaurantId, customerUserId: order.customerId, stamps: 1 })
    .onConflictDoUpdate({
      target: [loyaltyCards.restaurantId, loyaltyCards.customerUserId],
      set: { stamps: sql`${loyaltyCards.stamps} + 1`, updatedAt: now },
    })
    .returning();
  if (card!.stamps < program.ordersRequired) return;

  const coupon = await createReward(tx, program, order.customerId, now);
  await tx
    .update(loyaltyCards)
    .set({ stamps: 0, rewardsEarned: sql`${loyaltyCards.rewardsEarned} + 1`, updatedAt: now })
    .where(
      and(
        eq(loyaltyCards.restaurantId, order.restaurantId),
        eq(loyaltyCards.customerUserId, order.customerId),
      ),
    );
  await tx
    .update(loyaltyStamps)
    .set({ couponId: coupon.id })
    .where(eq(loyaltyStamps.restaurantOrderId, order.id));
  await enqueueEvent(tx, {
    aggregate: 'coupon',
    aggregateId: coupon.id,
    eventType: LOYALTY_EVENTS.rewardEarned,
    payload: {
      couponId: coupon.id,
      restaurantId: order.restaurantId,
      userId: order.customerId,
      orderId: order.id,
    },
  });
}

/** Fields audited on every change. */
const audited = (p: LoyaltyProgram) => ({
  active: p.active,
  ordersRequired: p.ordersRequired,
  minOrderOre: p.minOrderOre,
  rewardType: p.rewardType,
  rewardAmountOre: p.rewardAmountOre,
  rewardPercent: p.rewardPercent,
  rewardMaxOre: p.rewardMaxOre,
  rewardValidDays: p.rewardValidDays,
});

export interface LoyaltyStats {
  /** Customers with at least one stamp or reward. */
  customers: number;
  rewardsEarned: number;
  rewardsUsed: number;
}

export function createLoyaltyService({ db }: { db: Db }) {
  async function find(tx: DbOrTx, restaurantId: string) {
    const [row] = await tx
      .select()
      .from(loyaltyPrograms)
      .where(eq(loyaltyPrograms.restaurantId, restaurantId))
      .limit(1);
    return row ?? null;
  }

  async function stats(restaurantId: string): Promise<LoyaltyStats> {
    const [cards] = await db
      .select({
        customers: sql<number>`count(*)::int`,
        rewards: sql<number>`coalesce(sum(${loyaltyCards.rewardsEarned}), 0)::int`,
      })
      .from(loyaltyCards)
      .where(eq(loyaltyCards.restaurantId, restaurantId));
    const [used] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(coupons)
      .where(
        and(
          eq(coupons.restaurantId, restaurantId),
          isNotNull(coupons.customerUserId),
          gt(coupons.usedCount, 0),
        ),
      );
    return {
      customers: cards?.customers ?? 0,
      rewardsEarned: cards?.rewards ?? 0,
      rewardsUsed: used?.n ?? 0,
    };
  }

  return {
    async get(restaurantId: string) {
      return { program: await find(db, restaurantId), stats: await stats(restaurantId) };
    },

    /** The programme customers see on the restaurant page (null: none). */
    async publicProgram(restaurantId: string) {
      const program = await find(db, restaurantId);
      return program?.active ? program : null;
    },

    /** Creates or changes the stamp card. Stamps already collected stay. */
    async save(scope: CouponScope, body: LoyaltyProgramBody, ctx: AuditContext, now = new Date()) {
      await db.transaction(async (tx) => {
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
        const before = await find(tx, scope.restaurantId);
        if ((before?.version ?? 0) !== body.version) {
          throw LoyaltyErrors.versionConflict(before?.version ?? 0);
        }
        const fixed = body.rewardType === 'fixed';
        const values = {
          active: body.active,
          ordersRequired: body.ordersRequired,
          minOrderOre: body.minOrderOre,
          rewardType: body.rewardType,
          rewardAmountOre: fixed ? body.rewardAmountOre! : null,
          rewardPercent: fixed ? null : body.rewardPercent!,
          rewardMaxOre: fixed ? null : (body.rewardMaxOre ?? null),
          rewardValidDays: body.rewardValidDays,
          updatedAt: now,
        };
        const [row] = await tx
          .insert(loyaltyPrograms)
          .values({ restaurantId: scope.restaurantId, ...values })
          .onConflictDoUpdate({
            target: loyaltyPrograms.restaurantId,
            set: { ...values, version: sql`${loyaltyPrograms.version} + 1` },
          })
          .returning();
        await recordAudit(tx, ctx, {
          action: before ? 'loyalty.updated' : 'loyalty.created',
          entity: 'loyalty_program',
          entityId: scope.restaurantId,
          merchantId: scope.merchantId,
          restaurantId: scope.restaurantId,
          before: before ? audited(before) : null,
          after: audited(row!),
        });
      });
      return this.get(scope.restaurantId);
    },

    /** A customer's running cards, and rewards they can still use. */
    async rewards(userId: string, now = new Date()) {
      const cards = await db
        .select({ card: loyaltyCards, program: loyaltyPrograms, restaurant: restaurants })
        .from(loyaltyCards)
        .innerJoin(loyaltyPrograms, eq(loyaltyPrograms.restaurantId, loyaltyCards.restaurantId))
        .innerJoin(restaurants, eq(restaurants.id, loyaltyCards.restaurantId))
        .where(and(eq(loyaltyCards.customerUserId, userId), loyaltyPrograms.active))
        .orderBy(asc(restaurants.name));
      const rewards = await db
        .select({ coupon: coupons, restaurant: restaurants })
        .from(coupons)
        .innerJoin(restaurants, eq(restaurants.id, coupons.restaurantId))
        .where(
          and(
            eq(coupons.customerUserId, userId),
            coupons.active,
            isNull(coupons.deletedAt),
            eq(coupons.usedCount, 0),
            or(isNull(coupons.validUntil), gt(coupons.validUntil, now)),
          ),
        )
        .orderBy(asc(coupons.validUntil));
      return { cards, rewards };
    },
  };
}

export type LoyaltyService = ReturnType<typeof createLoyaltyService>;

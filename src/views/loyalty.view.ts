import type { Coupon } from '../models/coupons.js';
import type { LoyaltyProgram } from '../models/loyalty.js';
import type { Restaurant } from '../models/merchants.js';
import type { LoyaltyService } from '../services/loyalty.service.js';

/** What a full card gives. */
const rewardView = (p: LoyaltyProgram) => ({
  type: p.rewardType,
  amountOre: p.rewardAmountOre,
  percent: p.rewardPercent,
  maxDiscountOre: p.rewardMaxOre,
  validDays: p.rewardValidDays,
});

/** On the public restaurant page. */
export const publicLoyaltyView = (p: LoyaltyProgram | null) =>
  p
    ? { ordersRequired: p.ordersRequired, minOrderOre: p.minOrderOre, reward: rewardView(p) }
    : null;

export const merchantLoyaltyView = ({
  program: p,
  stats,
}: Awaited<ReturnType<LoyaltyService['get']>>) => ({
  program: p
    ? {
        active: p.active,
        ordersRequired: p.ordersRequired,
        minOrderOre: p.minOrderOre,
        rewardType: p.rewardType,
        rewardAmountOre: p.rewardAmountOre,
        rewardPercent: p.rewardPercent,
        rewardMaxOre: p.rewardMaxOre,
        rewardValidDays: p.rewardValidDays,
        version: p.version,
        updatedAt: p.updatedAt.toISOString(),
      }
    : null,
  stats,
});

const where = (r: Restaurant) => ({ id: r.id, slug: r.slug, name: r.name });
const couponOf = (c: Coupon) => ({
  id: c.id,
  code: c.code,
  type: c.type,
  amountOre: c.amountOre,
  percent: c.percent,
  maxDiscountOre: c.maxDiscountOre,
  validUntil: c.validUntil?.toISOString() ?? null,
});

export const rewardsView = ({
  cards,
  rewards,
}: Awaited<ReturnType<LoyaltyService['rewards']>>) => ({
  cards: cards.map(({ card, program, restaurant }) => ({
    restaurant: where(restaurant),
    // The restaurant may have lowered the number since: one more order then fills the card.
    stamps: Math.min(card.stamps, program.ordersRequired - 1),
    ordersRequired: program.ordersRequired,
    minOrderOre: program.minOrderOre,
    reward: rewardView(program),
    rewardsEarned: card.rewardsEarned,
  })),
  rewards: rewards.map(({ coupon, restaurant }) => ({
    ...couponOf(coupon),
    restaurant: where(restaurant),
  })),
});

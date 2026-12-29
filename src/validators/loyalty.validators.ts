import { z } from 'zod';
import {
  COUPON_MAX_AMOUNT_ORE,
  COUPON_MAX_MIN_SUBTOTAL_ORE,
  COUPON_TYPES,
} from '../config/coupons.js';
import { LOYALTY_ORDERS, LOYALTY_VALID_DAYS } from '../config/loyalty.js';

const amount = z.number().int().min(1).max(COUPON_MAX_AMOUNT_ORE);

/** The whole stamp card; `version` 0 creates it. */
export const loyaltyProgramBody = z
  .object({
    version: z.number().int().min(0),
    active: z.boolean(),
    ordersRequired: z.number().int().min(LOYALTY_ORDERS.min).max(LOYALTY_ORDERS.max),
    minOrderOre: z.number().int().min(0).max(COUPON_MAX_MIN_SUBTOTAL_ORE).default(0),
    rewardType: z.enum(COUPON_TYPES),
    rewardAmountOre: amount.nullish(),
    rewardPercent: z.number().int().min(1).max(100).nullish(),
    rewardMaxOre: amount.nullish(),
    rewardValidDays: z
      .number()
      .int()
      .min(LOYALTY_VALID_DAYS.min)
      .max(LOYALTY_VALID_DAYS.max)
      .default(LOYALTY_VALID_DAYS.default),
  })
  .strict()
  .superRefine((v, ctx) => {
    const issue = (path: string, message: string) =>
      ctx.addIssue({ code: 'custom', path: [path], message });
    if (v.rewardType === 'fixed') {
      if (v.rewardAmountOre == null) issue('rewardAmountOre', 'required for fixed');
      if (v.rewardPercent != null) issue('rewardPercent', 'only for percent rewards');
      if (v.rewardMaxOre != null) issue('rewardMaxOre', 'only for percent rewards');
    } else {
      if (v.rewardPercent == null) issue('rewardPercent', 'required for percent');
      if (v.rewardAmountOre != null) issue('rewardAmountOre', 'only for fixed rewards');
    }
  });
export type LoyaltyProgramBody = z.infer<typeof loyaltyProgramBody>;

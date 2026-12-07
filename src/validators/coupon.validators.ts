import { z } from 'zod';
import {
  COUPON_CODE_PATTERN,
  COUPON_FULFILMENTS,
  COUPON_MAX_AMOUNT_ORE,
  COUPON_MAX_MIN_SUBTOTAL_ORE,
  COUPON_MAX_PER_CUSTOMER,
  COUPON_MAX_USAGE_LIMIT,
  COUPON_TYPES,
} from '../config/coupons.js';

/** Trimmed and upper-cased: "sommer-10" and "SOMMER-10" are the same code. */
export const couponCode = z
  .string()
  .trim()
  .transform((s) => s.toUpperCase())
  .pipe(z.string().regex(COUPON_CODE_PATTERN, '3–32 letters (A–Z), digits or hyphens'));

const amount = z.number().int().min(1).max(COUPON_MAX_AMOUNT_ORE);
const fields = {
  code: couponCode,
  type: z.enum(COUPON_TYPES),
  /** Fixed coupons: øre off the food subtotal. */
  amountOre: amount,
  /** Percent coupons: 1–100 % of the food subtotal. */
  percent: z.number().int().min(1).max(100),
  /** Percent coupons: the most they take off (optional). */
  maxDiscountOre: amount.nullable(),
  minSubtotalOre: z.number().int().min(0).max(COUPON_MAX_MIN_SUBTOTAL_ORE),
  validFrom: z.coerce.date().nullable(),
  validUntil: z.coerce.date().nullable(),
  usageLimit: z.number().int().min(1).max(COUPON_MAX_USAGE_LIMIT).nullable(),
  perCustomerLimit: z.number().int().min(1).max(COUPON_MAX_PER_CUSTOMER).nullable(),
  firstOrderOnly: z.boolean(),
  fulfilment: z.enum(COUPON_FULFILMENTS),
};

const datesInOrder = (v: { validFrom?: Date | null; validUntil?: Date | null }) =>
  !v.validFrom || !v.validUntil || v.validFrom < v.validUntil;

export const createCouponBody = z
  .object({
    code: fields.code,
    type: fields.type,
    amountOre: fields.amountOre.optional(),
    percent: fields.percent.optional(),
    maxDiscountOre: fields.maxDiscountOre.optional(),
    minSubtotalOre: fields.minSubtotalOre.optional(),
    validFrom: fields.validFrom.optional(),
    validUntil: fields.validUntil.optional(),
    usageLimit: fields.usageLimit.optional(),
    perCustomerLimit: fields.perCustomerLimit.optional(),
    firstOrderOnly: fields.firstOrderOnly.optional(),
    fulfilment: fields.fulfilment.optional(),
    active: z.boolean().optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.type === 'fixed') {
      if (v.amountOre === undefined)
        ctx.addIssue({ code: 'custom', path: ['amountOre'], message: 'required for fixed' });
      for (const k of ['percent', 'maxDiscountOre'] as const) {
        if (v[k] !== undefined && v[k] !== null)
          ctx.addIssue({ code: 'custom', path: [k], message: 'only for percent coupons' });
      }
    } else {
      if (v.percent === undefined)
        ctx.addIssue({ code: 'custom', path: ['percent'], message: 'required for percent' });
      if (v.amountOre !== undefined)
        ctx.addIssue({ code: 'custom', path: ['amountOre'], message: 'only for fixed coupons' });
    }
    if (!datesInOrder(v))
      ctx.addIssue({ code: 'custom', path: ['validUntil'], message: 'must be after validFrom' });
    if (
      v.usageLimit != null &&
      v.perCustomerLimit != null &&
      v.perCustomerLimit > v.usageLimit
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['perCustomerLimit'],
        message: 'cannot be above usageLimit',
      });
    }
  });
export type CreateCouponBody = z.infer<typeof createCouponBody>;

/** Partial; `version` (from the last read) guards against overwriting someone else's change. */
export const updateCouponBody = z
  .object({
    version: z.number().int().min(1),
    code: fields.code.optional(),
    type: fields.type.optional(),
    amountOre: fields.amountOre.optional(),
    percent: fields.percent.optional(),
    maxDiscountOre: fields.maxDiscountOre.optional(),
    minSubtotalOre: fields.minSubtotalOre.optional(),
    validFrom: fields.validFrom.optional(),
    validUntil: fields.validUntil.optional(),
    usageLimit: fields.usageLimit.optional(),
    perCustomerLimit: fields.perCustomerLimit.optional(),
    firstOrderOnly: fields.firstOrderOnly.optional(),
    fulfilment: fields.fulfilment.optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 1, 'nothing to update')
  .refine(datesInOrder, { path: ['validUntil'], message: 'must be after validFrom' })
  .refine((v) => !(v.amountOre !== undefined && v.percent !== undefined), {
    path: ['amountOre'],
    message: 'a coupon is either fixed or percent',
  });
export type UpdateCouponBody = z.infer<typeof updateCouponBody>;

export const couponParams = z.object({ couponId: z.uuid() });

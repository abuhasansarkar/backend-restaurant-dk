import type { Coupon } from '../models/coupons.js';

const iso = (d: Date | null) => d?.toISOString() ?? null;

/** Where a coupon stands now, for the merchant list. */
export function couponStatus(c: Coupon, now = new Date()) {
  if (!c.active) return 'inactive' as const;
  if (c.validFrom && now < c.validFrom) return 'scheduled' as const;
  if (c.validUntil && now >= c.validUntil) return 'expired' as const;
  if (c.usageLimit !== null && c.usedCount >= c.usageLimit) return 'used_up' as const;
  return 'live' as const;
}

export const couponView = (c: Coupon, now = new Date()) => ({
  id: c.id,
  code: c.code,
  type: c.type,
  amountOre: c.amountOre,
  percent: c.percent,
  maxDiscountOre: c.maxDiscountOre,
  minSubtotalOre: c.minSubtotalOre,
  validFrom: iso(c.validFrom),
  validUntil: iso(c.validUntil),
  usageLimit: c.usageLimit,
  perCustomerLimit: c.perCustomerLimit,
  firstOrderOnly: c.firstOrderOnly,
  fulfilment: c.fulfilment,
  active: c.active,
  status: couponStatus(c, now),
  /** Uses by orders that still count (given back when an order is rejected or cancelled). */
  usedCount: c.usedCount,
  version: c.version,
  createdAt: c.createdAt.toISOString(),
  updatedAt: c.updatedAt.toISOString(),
});

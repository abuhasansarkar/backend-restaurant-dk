/** Restaurant coupons (F27). The restaurant funds every discount: no platform money, no commission. */

export const COUPON_TYPES = ['fixed', 'percent'] as const;
export type CouponType = (typeof COUPON_TYPES)[number];

export const COUPON_FULFILMENTS = ['any', 'delivery', 'pickup'] as const;
export type CouponFulfilment = (typeof COUPON_FULFILMENTS)[number];

/** Codes are stored upper-case: letters, digits and hyphens. */
export const COUPON_CODE_PATTERN = /^[A-Z0-9-]{3,32}$/;
export const MAX_COUPONS_PER_RESTAURANT = 200;
/** A fixed discount or a percentage cap: at most 1,000 kr. */
export const COUPON_MAX_AMOUNT_ORE = 100_000;
export const COUPON_MAX_MIN_SUBTOTAL_ORE = 1_000_000;
export const COUPON_MAX_USAGE_LIMIT = 1_000_000;
export const COUPON_MAX_PER_CUSTOMER = 100;

/**
 * Order statuses that give the coupon use back (D17): the order ended without the customer
 * getting it. Completed (and later refunded) orders keep their use.
 */
export const COUPON_RELEASE_STATUSES = [
  'rejected',
  'expired',
  'cancelled_by_customer',
  'cancelled_by_restaurant',
  'cancelled_by_admin',
  'payment_expired',
] as const;

/** Orders that do not count as a "first order" at the restaurant: the same set. */
export const NOT_AN_ORDER_STATUSES = COUPON_RELEASE_STATUSES;

export const COUPON_EVENTS = {
  /** A coupon of a restaurant was created, changed, switched or deleted. */
  changed: 'coupon.changed',
} as const;

/** What a placed order remembers about its coupon; later edits never change it. */
export interface CouponSnapshot {
  couponId: string;
  code: string;
  type: CouponType;
  percent: number | null;
  amountOre: number | null;
  maxDiscountOre: number | null;
}

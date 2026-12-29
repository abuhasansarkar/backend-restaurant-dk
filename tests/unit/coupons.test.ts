import { describe, expect, it } from 'vitest';
import { roleHasPermission } from '../../src/config/permissions.js';
import type { Coupon } from '../../src/models/coupons.js';
import { MERCHANT_ROUTES } from '../../src/routes/merchant/merchant-route-table.js';
import {
  couponCustomerKey,
  couponDiscountOre,
  couponStateError,
  normalizeCouponCode,
} from '../../src/services/coupon.service.js';
import { allocateDiscount } from '../../src/utils/vat.js';
import { createCouponBody, updateCouponBody } from '../../src/validators/coupon.validators.js';
import { couponStatus } from '../../src/views/coupon.view.js';

const NOW = new Date('2026-12-07T12:00:00Z');
const coupon = (over: Partial<Coupon> = {}): Coupon => ({
  id: '0190a000-0000-7000-8000-000000000001',
  restaurantId: '0190a000-0000-7000-8000-000000000002',
  code: 'SOMMER-10',
  type: 'percent',
  amountOre: null,
  percent: 10,
  maxDiscountOre: null,
  minSubtotalOre: 0,
  validFrom: null,
  validUntil: null,
  usageLimit: null,
  perCustomerLimit: null,
  firstOrderOnly: false,
  fulfilment: 'any',
  active: true,
  usedCount: 0,
  customerUserId: null,
  version: 1,
  createdBy: null,
  createdAt: NOW,
  updatedAt: NOW,
  deletedAt: null,
  ...over,
});

describe('allocateDiscount (D18, largest remainder)', () => {
  const RATES = [2500, 1200, 0];
  it('every discount 0–500 øre over 1–3 groups: exact sum, no negatives, never above a group', () => {
    const groupSets = [
      [{ rateBp: 2500, grossOre: 500 }],
      [
        { rateBp: 2500, grossOre: 333 },
        { rateBp: 1200, grossOre: 167 },
      ],
      [
        { rateBp: 2500, grossOre: 101 },
        { rateBp: 1200, grossOre: 299 },
        { rateBp: 0, grossOre: 100 },
      ],
      [
        { rateBp: 2500, grossOre: 1 },
        { rateBp: 1200, grossOre: 1 },
        { rateBp: 0, grossOre: 498 },
      ],
    ];
    for (const groups of groupSets) {
      for (let d = 0; d <= 500; d++) {
        const out = allocateDiscount(d, groups);
        const sum = [...out.values()].reduce((s, v) => s + v, 0);
        expect(sum).toBe(d);
        for (const [rate, share] of out) {
          expect(RATES).toContain(rate);
          expect(share).toBeGreaterThan(0);
          expect(share).toBeLessThanOrEqual(groups.find((g) => g.rateBp === rate)!.grossOre);
        }
        // Deterministic: the same input gives the same split, whatever the group order.
        expect([...allocateDiscount(d, [...groups].reverse())].sort()).toEqual([...out].sort());
      }
    }
  });

  it('proportional; equal remainders go to the higher rate; same rates merge', () => {
    expect(
      allocateDiscount(100, [
        { rateBp: 2500, grossOre: 300 },
        { rateBp: 1200, grossOre: 100 },
      ]),
    ).toEqual(
      new Map([
        [2500, 75],
        [1200, 25],
      ]),
    );
    expect(
      allocateDiscount(1, [
        { rateBp: 1200, grossOre: 100 },
        { rateBp: 2500, grossOre: 100 },
      ]),
    ).toEqual(new Map([[2500, 1]]));
    expect(
      allocateDiscount(10, [
        { rateBp: 2500, grossOre: 50 },
        { rateBp: 2500, grossOre: 50 },
      ]),
    ).toEqual(new Map([[2500, 10]]));
    expect(allocateDiscount(0, [{ rateBp: 2500, grossOre: 100 }]).size).toBe(0);
  });

  it('refuses a discount outside 0..total', () => {
    expect(() => allocateDiscount(101, [{ rateBp: 2500, grossOre: 100 }])).toThrow(RangeError);
    expect(() => allocateDiscount(-1, [{ rateBp: 2500, grossOre: 100 }])).toThrow(RangeError);
    expect(() => allocateDiscount(1.5, [{ rateBp: 2500, grossOre: 100 }])).toThrow(RangeError);
  });
});

describe('couponDiscountOre', () => {
  it('fixed: the amount, never above the subtotal', () => {
    const c = coupon({ type: 'fixed', amountOre: 2500, percent: null });
    expect(couponDiscountOre(c, 10000)).toBe(2500);
    expect(couponDiscountOre(c, 1800)).toBe(1800);
  });
  it('percent: half up to whole øre, capped by maxDiscountOre', () => {
    expect(couponDiscountOre(coupon({ percent: 10 }), 20500)).toBe(2050);
    expect(couponDiscountOre(coupon({ percent: 10 }), 15)).toBe(2); // 1.5 → 2
    expect(couponDiscountOre(coupon({ percent: 10 }), 14)).toBe(1); // 1.4 → 1
    expect(couponDiscountOre(coupon({ percent: 15 }), 999)).toBe(150); // 149.85 → 150
    expect(couponDiscountOre(coupon({ percent: 50, maxDiscountOre: 5000 }), 20000)).toBe(5000);
    expect(couponDiscountOre(coupon({ percent: 100 }), 12345)).toBe(12345);
  });
});

describe('couponStateError', () => {
  const at = { now: NOW, fulfilment: 'delivery' as const, foodSubtotalOre: 10000 };
  it('the order of the checks', () => {
    expect(couponStateError(coupon(), at)).toBeNull();
    expect(couponStateError(coupon({ active: false, validUntil: NOW }), at)).toBe(
      'COUPON_INACTIVE',
    );
    expect(couponStateError(coupon({ validFrom: new Date(NOW.getTime() + 1) }), at)).toBe(
      'COUPON_NOT_STARTED',
    );
    expect(couponStateError(coupon({ validUntil: NOW }), at)).toBe('COUPON_EXPIRED');
    expect(couponStateError(coupon({ fulfilment: 'pickup' }), at)).toBe(
      'COUPON_FULFILMENT_NOT_ALLOWED',
    );
    expect(couponStateError(coupon({ usageLimit: 3, usedCount: 3 }), at)).toBe(
      'COUPON_USAGE_LIMIT_REACHED',
    );
    expect(couponStateError(coupon({ minSubtotalOre: 10001 }), at)).toBe(
      'COUPON_MIN_ORDER_NOT_MET',
    );
    expect(couponStateError(coupon({ minSubtotalOre: 10000 }), at)).toBeNull();
  });
});

describe('couponStatus', () => {
  it('inactive, scheduled, expired, used up, live', () => {
    expect(couponStatus(coupon({ active: false }), NOW)).toBe('inactive');
    expect(couponStatus(coupon({ validFrom: new Date('2027-01-01') }), NOW)).toBe('scheduled');
    expect(couponStatus(coupon({ validUntil: new Date('2026-01-01') }), NOW)).toBe('expired');
    expect(couponStatus(coupon({ usageLimit: 1, usedCount: 1 }), NOW)).toBe('used_up');
    expect(couponStatus(coupon(), NOW)).toBe('live');
  });
});

describe('coupon codes and customer keys', () => {
  it('normalises and hashes', () => {
    expect(normalizeCouponCode('  sommer-10 ')).toBe('SOMMER-10');
    expect(couponCustomerKey('+4512345678')).toMatch(/^[0-9a-f]{64}$/);
    expect(couponCustomerKey('+4512345678')).not.toBe(couponCustomerKey('+4512345679'));
  });
});

describe('coupon validators', () => {
  it('create: fixed and percent need their own fields only', () => {
    expect(createCouponBody.parse({ code: 'velkommen', type: 'fixed', amountOre: 500 })).toEqual({
      code: 'VELKOMMEN',
      type: 'fixed',
      amountOre: 500,
    });
    expect(createCouponBody.safeParse({ code: 'ABC', type: 'fixed' }).success).toBe(false);
    expect(
      createCouponBody.safeParse({ code: 'ABC', type: 'fixed', amountOre: 500, percent: 10 })
        .success,
    ).toBe(false);
    expect(createCouponBody.safeParse({ code: 'ABC', type: 'percent' }).success).toBe(false);
    expect(
      createCouponBody.safeParse({ code: 'ABC', type: 'percent', percent: 10, maxDiscountOre: 500 })
        .success,
    ).toBe(true);
  });
  it('create: rejects bad codes, unknown fields, dates out of order, limits that clash', () => {
    const ok = { code: 'ABC', type: 'percent', percent: 10 };
    for (const bad of [
      { ...ok, code: 'AB' },
      { ...ok, code: 'MED MELLEMRUM' },
      { ...ok, code: 'Æble' },
      { ...ok, percent: 101 },
      { ...ok, percent: 0 },
      { ...ok, surprise: true },
      { ...ok, validFrom: '2027-01-02T00:00:00Z', validUntil: '2027-01-01T00:00:00Z' },
      { ...ok, usageLimit: 2, perCustomerLimit: 3 },
      { code: 'ABC', type: 'fixed', amountOre: 100_001 },
      { code: 'ABC', type: 'fixed', amountOre: 12.5 },
    ]) {
      expect(createCouponBody.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });
  it('update: version needed, something to change, not both kinds at once', () => {
    expect(updateCouponBody.safeParse({ version: 1, amountOre: 1000 }).success).toBe(true);
    expect(updateCouponBody.safeParse({ amountOre: 1000 }).success).toBe(false);
    expect(updateCouponBody.safeParse({ version: 1 }).success).toBe(false);
    expect(updateCouponBody.safeParse({ version: 1, amountOre: 1, percent: 1 }).success).toBe(
      false,
    );
    expect(updateCouponBody.safeParse({ version: 1, active: false }).success).toBe(false);
  });
});

describe('coupon routes and permission', () => {
  it('seven routes under the restaurant, all behind coupon.manage', () => {
    const rows = MERCHANT_ROUTES.filter((r) => r.id.startsWith('coupon.'));
    expect(rows.map((r) => r.id).sort()).toEqual(
      [
        'coupon.activate',
        'coupon.create',
        'coupon.deactivate',
        'coupon.delete',
        'coupon.get',
        'coupon.list',
        'coupon.update',
      ].sort(),
    );
    for (const r of rows) {
      expect(r.permission).toBe('coupon.manage');
      expect(r.path.startsWith('/restaurants/:restaurantId/coupons')).toBe(true);
    }
  });
  it('owners and managers only', () => {
    for (const role of ['owner', 'manager', 'cashier', 'kitchen', 'driver'] as const) {
      expect(roleHasPermission(role, 'coupon.manage'), role).toBe(
        role === 'owner' || role === 'manager',
      );
    }
  });
});

import { describe, expect, it } from 'vitest';
import { groupVat } from '../../src/services/checkout.service.js';
import type { PricedGroup } from '../../src/services/pricing.service.js';
import { formatOrderNumber, orderPrefix, stableStringify } from '../../src/utils/order-number.js';
import { includedVat, vatBreakdown } from '../../src/utils/vat.js';
import {
  checkoutQuoteBody,
  encodeOrdersCursor,
  myOrdersQuery,
  placeCheckoutBody,
} from '../../src/validators/checkout.validators.js';

// gross øre, rate (bp), expected VAT øre — hand-computed: gross × rate ÷ (1 + rate), half-up.
const VAT_TABLE: [number, number, number][] = [
  // 25 %: VAT = gross ÷ 5
  [0, 2500, 0],
  [1, 2500, 0],
  [2, 2500, 0],
  [3, 2500, 1],
  [4, 2500, 1],
  [5, 2500, 1],
  [7, 2500, 1],
  [8, 2500, 2],
  [10, 2500, 2],
  [13, 2500, 3],
  [100, 2500, 20],
  [2500, 2500, 500],
  [2900, 2500, 580],
  [4900, 2500, 980],
  [8000, 2500, 1600],
  [8001, 2500, 1600],
  [8003, 2500, 1601],
  [9999, 2500, 2000],
  [12345, 2500, 2469],
  [99999, 2500, 20000],
  [100000, 2500, 20000],
  // 12 %: VAT = gross × 3 ÷ 28 (14 → 1.5 rounds up)
  [4, 1200, 0],
  [5, 1200, 1],
  [9, 1200, 1],
  [10, 1200, 1],
  [14, 1200, 2],
  [28, 1200, 3],
  [42, 1200, 5],
  [100, 1200, 11],
  // 20 %: VAT = gross ÷ 6 (exact halves round up)
  [2, 2000, 0],
  [3, 2000, 1],
  [6, 2000, 1],
  [9, 2000, 2],
  [15, 2000, 3],
  // 0 %
  [12345, 0, 0],
  [0, 0, 0],
  // negative amounts (corrections) mirror positive ones
  [-3, 2500, -1],
  [-8, 2500, -2],
  [-14, 1200, -2],
  [-100000, 2500, -20000],
];

describe('VAT included in a gross amount', () => {
  for (const [gross, rate, vat] of VAT_TABLE) {
    it(`${gross} øre @ ${rate / 100} % → ${vat}`, () => {
      expect(includedVat(gross, rate)).toBe(vat);
    });
  }

  it('refuses non-integer amounts and negative rates', () => {
    expect(() => includedVat(10.5, 2500)).toThrow(TypeError);
    expect(() => includedVat(100, -1)).toThrow(TypeError);
  });
});

describe('VAT breakdown', () => {
  it('sums per rate, rounding each line on its own', () => {
    expect(
      vatBreakdown([
        { grossOre: 8000, rateBp: 2500 },
        { grossOre: 2500, rateBp: 2500 },
        { grossOre: 2900, rateBp: 2500 },
      ]),
    ).toEqual([{ rateBp: 2500, grossOre: 13400, vatOre: 2680 }]);
    // Two 3-øre lines: 1 + 1, not round(6 ÷ 5) = 1.
    expect(
      vatBreakdown([
        { grossOre: 3, rateBp: 2500 },
        { grossOre: 3, rateBp: 2500 },
      ]),
    ).toEqual([{ rateBp: 2500, grossOre: 6, vatOre: 2 }]);
  });

  it('lists the highest rate first and skips zero lines', () => {
    expect(
      vatBreakdown([
        { grossOre: 1000, rateBp: 0 },
        { grossOre: 0, rateBp: 1200 },
        { grossOre: 5000, rateBp: 2500 },
      ]),
    ).toEqual([
      { rateBp: 2500, grossOre: 5000, vatOre: 1000 },
      { rateBp: 0, grossOre: 1000, vatOre: 0 },
    ]);
    expect(vatBreakdown([])).toEqual([]);
  });

  it('a group: lines at their item rate, the delivery fee at 25 %, unavailable lines ignored', () => {
    const line = (lineTotalOre: number, vatRateBp: number, available = true) =>
      ({
        available,
        item: { vatRateBp },
        lineTotalOre,
        // F28: pricing gives every line its total per VAT rate.
        vatParts: available ? [{ rateBp: vatRateBp, grossOre: lineTotalOre }] : [],
      }) as unknown as PricedGroup['lines'][number];
    expect(
      groupVat({
        lines: [line(10000, 2500), line(2800, 1200), line(5000, 2500, false)],
        deliveryFeeOre: 2900,
      }),
    ).toEqual([
      { rateBp: 2500, grossOre: 12900, vatOre: 2580 },
      { rateBp: 1200, grossOre: 2800, vatOre: 300 },
    ]);
  });
});

describe('order numbers', () => {
  it.each([
    ['Demo Pizzeria', 'DP'],
    ['pizza', 'P'],
    ['Ærø Kebab', 'AK'],
    ['Øl & Mad', 'OM'],
    ['Café René Bistro Extra', 'CRB'],
    ["Mama's Kitchen", 'MK'],
    ['123 Sushi', 'S'],
    ['123', 'R'],
    ['', 'R'],
  ])('%s → %s', (name, prefix) => {
    expect(orderPrefix(name)).toBe(prefix);
  });

  it('formats prefix and number', () => {
    expect(formatOrderNumber('DP', 1001)).toBe('DP-1001');
  });
});

describe('request hashing', () => {
  it('ignores key order and undefined values, keeps array order', () => {
    expect(stableStringify({ b: 1, a: { d: [2, 1], c: undefined } })).toBe(
      stableStringify({ a: { d: [2, 1] }, b: 1 }),
    );
    expect(stableStringify({ a: [1, 2] })).not.toBe(stableStringify({ a: [2, 1] }));
    expect(stableStringify({ at: new Date('2026-12-06T10:00:00Z') })).toBe(
      '{"at":"2026-12-06T10:00:00.000Z"}',
    );
    expect(stableStringify(null)).toBe('null');
  });
});

describe('checkout validators', () => {
  const R1 = '0190f3a2-0000-7000-8000-000000000001';
  const R2 = '0190f3a2-0000-7000-8000-000000000002';
  const group = (extra: Record<string, unknown> = {}) => ({
    restaurantId: R1,
    fulfilment: 'delivery',
    paymentMethod: 'pay_on_delivery',
    ...extra,
  });

  it('accepts COD matching the fulfilment; empty notes become null', () => {
    const r = placeCheckoutBody.parse({
      groups: [
        group({ note: '  ' }),
        group({ restaurantId: R2, fulfilment: 'pickup', paymentMethod: 'pay_at_pickup' }),
      ],
    });
    expect(r.groups[0]!.note).toBeNull();
  });

  it('online methods pass validation (F25: availability is checked when placing); refuses a mismatched cash method and a restaurant twice', () => {
    expect(
      placeCheckoutBody.safeParse({ groups: [group({ paymentMethod: 'online_card' })] }).success,
    ).toBe(true);
    // One hosted payment page per checkout: one online method.
    expect(
      placeCheckoutBody.safeParse({
        groups: [
          group({ paymentMethod: 'online_card' }),
          group({
            restaurantId: '0190a8b2-7c1d-7e3f-8a4b-123456789abd',
            paymentMethod: 'online_mobilepay',
          }),
        ],
      }).success,
    ).toBe(false);
    expect(
      placeCheckoutBody.safeParse({ groups: [group({ paymentMethod: 'pay_at_pickup' })] }).success,
    ).toBe(false);
    expect(placeCheckoutBody.safeParse({ groups: [group(), group()] }).success).toBe(false);
    expect(placeCheckoutBody.safeParse({ groups: [] }).success).toBe(false);
  });

  it('client prices are not accepted, only an expected total', () => {
    expect(placeCheckoutBody.safeParse({ groups: [group({ priceOre: 1 })] }).success).toBe(false);
    expect(
      placeCheckoutBody.safeParse({ groups: [group({ expectedTotalOre: 12900 })] }).success,
    ).toBe(true);
    expect(placeCheckoutBody.safeParse({ groups: [group({ expectedTotalOre: -1 })] }).success).toBe(
      false,
    );
  });

  it('scheduled times must be on a 15-minute boundary', () => {
    expect(
      checkoutQuoteBody.safeParse({
        groups: [{ restaurantId: R1, fulfilment: 'pickup', scheduledFor: '2026-12-06T12:07:00Z' }],
      }).success,
    ).toBe(false);
  });

  it('order history cursor round-trips; garbage is refused', () => {
    const at = new Date('2026-12-06T10:00:00.123Z');
    expect(myOrdersQuery.parse({ cursor: encodeOrdersCursor(at, R1) }).cursor).toEqual({
      createdAt: at,
      id: R1,
    });
    expect(myOrdersQuery.safeParse({ cursor: 'not-a-cursor' }).success).toBe(false);
    expect(myOrdersQuery.parse({}).cursor).toBeUndefined();
  });
});

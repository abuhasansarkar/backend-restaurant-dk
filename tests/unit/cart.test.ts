import { describe, expect, it } from 'vitest';
import { configHash } from '../../src/services/cart.service.js';
import { availableSlots, selectLine, slotAvailable } from '../../src/services/pricing.service.js';
import {
  addCartItemBody,
  cartAddressBody,
  cartPrefsBody,
  updateCartItemBody,
} from '../../src/validators/cart.validators.js';
import {
  PRICING_AT,
  PRICING_CASES,
  PRICING_MENU,
  PRICING_RESTAURANT,
} from '../helpers/pricing-cases.js';

describe('pricing (shared table with checkout)', () => {
  for (const c of PRICING_CASES) {
    it(c.name, () => {
      const r = selectLine(
        PRICING_MENU,
        PRICING_RESTAURANT,
        c.itemId,
        c.variantId ?? null,
        c.optionIds ?? [],
        { at: c.at ?? PRICING_AT, fulfilment: c.fulfilment ?? 'delivery' },
      );
      if (c.error) {
        expect(r).toMatchObject({ ok: false, ...c.error });
      } else {
        expect(r).toMatchObject({ ok: true, unitPriceOre: c.unitPriceOre });
      }
    });
  }

  it('an item of another restaurant is not found', () => {
    expect(selectLine(PRICING_MENU, 'other', 'cola', null, [])).toMatchObject({
      ok: false,
      reason: 'REMOVED',
    });
  });
});

describe('line identity', () => {
  it('same item, variant, options (any order) and note = same hash', () => {
    const a = configHash('i', 'v', ['b', 'a'], null);
    expect(configHash('i', 'v', ['a', 'b'], null)).toBe(a);
    expect(configHash('i', 'v', ['a', 'b'], 'note')).not.toBe(a);
    expect(configHash('i', null, ['a', 'b'], null)).not.toBe(a);
    expect(configHash('i', 'v', ['a'], null)).not.toBe(a);
    expect(a).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe('scheduling slots', () => {
  const lunch = {
    weekly: [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({
      weekday,
      service: 'all' as const,
      opensAt: '11:00',
      closesAt: '14:00',
    })),
    specials: [],
  };
  // Monday 7 Dec 2026, 09:00 in Copenhagen.
  const at = new Date('2026-12-07T08:00:00Z');

  it('15-minute slots inside the hours, after the lead time, up to 7 days', () => {
    const slots = availableSlots('pickup', lunch, at, 20);
    // First: 11:00 + 20 min → 11:30 (next quarter); last: 14:00.
    expect(slots[0]!.toISOString()).toBe('2026-12-07T10:30:00.000Z');
    expect(
      slots
        .filter((s) => s.toISOString().startsWith('2026-12-07'))
        .at(-1)!
        .toISOString(),
    ).toBe('2026-12-07T13:00:00.000Z');
    expect(slots.every((s) => s.getTime() % 900_000 === 0)).toBe(true);
    expect(slots.at(-1)!.getTime() - at.getTime()).toBeLessThanOrEqual(7 * 24 * 3600_000);
    expect(new Set(slots.map((s) => s.toISOString().slice(0, 10))).size).toBe(7);
  });

  it('during opening hours the lead time counts from now', () => {
    const noon = new Date('2026-12-07T11:05:00Z'); // 12:05
    expect(availableSlots('delivery', lunch, noon, 40)[0]!.toISOString()).toBe(
      '2026-12-07T11:45:00.000Z',
    );
  });

  it('slotAvailable: aligned, inside, not in the past', () => {
    expect(slotAvailable(new Date('2026-12-07T11:00:00Z'), 'pickup', lunch, at, 20)).toBe(true);
    expect(slotAvailable(new Date('2026-12-07T11:07:00Z'), 'pickup', lunch, at, 20)).toBe(false);
    expect(slotAvailable(new Date('2026-12-07T16:00:00Z'), 'pickup', lunch, at, 20)).toBe(false);
    expect(slotAvailable(new Date('2026-12-07T07:00:00Z'), 'pickup', lunch, at, 20)).toBe(false);
    expect(slotAvailable(new Date('2026-12-20T11:00:00Z'), 'pickup', lunch, at, 20)).toBe(false);
  });
});

describe('cart bodies', () => {
  it('add: defaults, duplicate options, quantity bounds, blank note', () => {
    const id = '0190f6b2-0000-7000-8000-000000000001';
    expect(addCartItemBody.parse({ itemId: id })).toEqual({ itemId: id, optionIds: [], qty: 1 });
    expect(addCartItemBody.parse({ itemId: id, note: '  ' }).note).toBeNull();
    expect(addCartItemBody.safeParse({ itemId: id, optionIds: [id, id] }).success).toBe(false);
    expect(addCartItemBody.safeParse({ itemId: id, qty: 0 }).success).toBe(false);
    expect(addCartItemBody.safeParse({ itemId: id, qty: 100 }).success).toBe(false);
    expect(addCartItemBody.safeParse({ itemId: id, price: 1 }).success).toBe(false); // no prices from clients
  });

  it('update needs something; prefs need a 15-minute slot within 7 days', () => {
    expect(updateCartItemBody.safeParse({}).success).toBe(false);
    expect(cartPrefsBody.parse({ fulfilment: 'pickup' })).toEqual({ fulfilment: 'pickup' });
    const soon = new Date(Math.ceil(Date.now() / 900_000) * 900_000 + 3600_000);
    expect(
      cartPrefsBody.safeParse({ fulfilment: 'delivery', scheduledFor: soon.toISOString() }).success,
    ).toBe(true);
    expect(
      cartPrefsBody.safeParse({
        fulfilment: 'delivery',
        scheduledFor: new Date(soon.getTime() + 60_000).toISOString(),
      }).success,
    ).toBe(false);
    expect(
      cartPrefsBody.safeParse({
        fulfilment: 'delivery',
        scheduledFor: new Date(soon.getTime() + 30 * 24 * 3600_000).toISOString(),
      }).success,
    ).toBe(false);
  });

  it('address: a saved address id, or a provider id with normalised floor and door', () => {
    expect(cartAddressBody.parse({ providerId: 'x', floor: '2.', door: 'TH' })).toEqual({
      providerId: 'x',
      floor: '2',
      door: 'th',
    });
    expect(cartAddressBody.safeParse({ providerId: 'x', floor: 'roof' }).success).toBe(false);
    expect(cartAddressBody.safeParse({ addressId: 'not-a-uuid' }).success).toBe(false);
  });
});

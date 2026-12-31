import { describe, expect, it } from 'vitest';
import {
  beforePriceOre,
  discountedOre,
  offersAt,
  periodAt,
  priceKey,
  ranDuring,
  type OfferBook,
  type OfferTerms,
  type PriceSpan,
} from '../../src/services/offer-price.js';
import { copenhagenToUtc, parseHm } from '../../src/utils/time.js';

/*
 * F42: when an offer is on, what it costs, and the before price that may be shown. Days: 2 January
 * 2027 is a Saturday; summer time starts on 28 March 2027 and ends on 31 October 2027.
 */

/** Copenhagen wall-clock time → instant, e.g. dk('2027-01-02 14:00'). */
const dk = (s: string) => {
  const [date, time] = s.split(' ') as [string, string];
  return copenhagenToUtc(date, parseHm(time));
};
const local = (d: Date | number) =>
  new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Europe/Copenhagen',
    dateStyle: 'short',
    timeStyle: 'short',
  }).format(d);

const PIZZA = 'pizza';
let seq = 0;
const offer = (o: Partial<OfferTerms> = {}): OfferTerms => ({
  id: `offer-${seq++}`,
  nameDa: 'Tilbud',
  nameEn: null,
  kind: 'percent',
  percent: 20,
  amountOre: null,
  startsOn: '2027-01-02',
  endsOn: '2027-01-08',
  weekdays: null,
  windows: [],
  combineWithCoupons: false,
  items: [{ itemId: PIZZA, variantId: null, priceOre: null }],
  createdAt: dk('2026-12-20 12:00').getTime(),
  stoppedAt: null,
  ...o,
});
const hours = (...w: string[]) =>
  w.map((s) => {
    const [from, until] = s.split('-') as [string, string];
    return { from, until };
  });
const span = (priceOre: number, from: string, until: string | null = null): PriceSpan => ({
  priceOre,
  from: dk(from).getTime(),
  until: until ? dk(until).getTime() : null,
});
const book = (
  offers: OfferTerms[],
  spans: PriceSpan[] = [span(8900, '2026-06-01 00:00')],
  beforeDays = 30,
): OfferBook => ({ offers, prices: { [PIZZA]: spans }, beforeDays });

const on = (o: OfferTerms, s: string) => periodAt(o, dk(s))?.running ?? false;

describe('when an offer is on', () => {
  // The five examples of the plan, in the minute before and after every edge.
  const twoDays = offer({ startsOn: '2027-01-02', endsOn: '2027-01-03' });
  const afternoon = offer({ windows: hours('14:00-17:00') });
  const evening = offer({ windows: hours('18:00-22:00') });
  const both = offer({ windows: hours('18:00-22:00', '14:00-17:00') });
  const weekendNights = offer({ weekdays: [5, 6], windows: hours('22:00-02:00') });

  it.each([
    ['2 days, all day', twoDays, '2027-01-01 23:59', false],
    ['2 days, all day', twoDays, '2027-01-02 00:00', true],
    ['2 days, all day', twoDays, '2027-01-03 23:59', true],
    ['2 days, all day', twoDays, '2027-01-04 00:00', false],
    ['7 days 14–17', afternoon, '2027-01-02 13:59', false],
    ['7 days 14–17', afternoon, '2027-01-02 14:00', true],
    ['7 days 14–17', afternoon, '2027-01-08 16:59', true],
    ['7 days 14–17', afternoon, '2027-01-08 17:00', false],
    ['7 days 14–17', afternoon, '2027-01-09 15:00', false],
    ['7 days 14–17', afternoon, '2027-01-01 15:00', false],
    ['7 days 18–22', evening, '2027-01-05 17:59', false],
    ['7 days 18–22', evening, '2027-01-05 18:00', true],
    ['7 days 18–22', evening, '2027-01-05 21:59', true],
    ['7 days 18–22', evening, '2027-01-05 22:00', false],
    ['two windows a day', both, '2027-01-04 16:59', true],
    ['two windows a day', both, '2027-01-04 17:00', false],
    ['two windows a day', both, '2027-01-04 17:59', false],
    ['two windows a day', both, '2027-01-04 18:00', true],
    // 2 January is a Saturday, 8 January a Friday.
    ['Fri + Sat nights', weekendNights, '2027-01-02 00:30', false],
    ['Fri + Sat nights', weekendNights, '2027-01-02 22:00', true],
    ['Fri + Sat nights', weekendNights, '2027-01-03 01:59', true],
    ['Fri + Sat nights', weekendNights, '2027-01-03 02:00', false],
    ['Fri + Sat nights', weekendNights, '2027-01-03 22:30', false],
    // The night of the last day runs into the day after it.
    ['Fri + Sat nights', weekendNights, '2027-01-09 01:59', true],
    ['Fri + Sat nights', weekendNights, '2027-01-09 02:00', false],
    ['Fri + Sat nights', weekendNights, '2027-01-09 22:30', false],
  ])('%s: %#', (_name, o, at, expected) => {
    expect(on(o, at)).toBe(expected);
  });

  it('ends to the second: 16:59:59 is in, 17:00:00 is not', () => {
    const end = dk('2027-01-02 17:00').getTime();
    expect(periodAt(afternoon, new Date(end - 1))!.running).toBe(true);
    expect(periodAt(afternoon, new Date(end))!.running).toBe(false);
  });

  it('says when it ends, or when it starts next', () => {
    const p = (o: OfferTerms, at: string) => {
      const r = periodAt(o, dk(at));
      return r && [local(r.start), local(r.end), r.running];
    };
    expect(p(afternoon, '2027-01-02 15:00')).toEqual([
      '2027-01-02 14:00',
      '2027-01-02 17:00',
      true,
    ]);
    expect(p(afternoon, '2027-01-02 17:00')).toEqual([
      '2027-01-03 14:00',
      '2027-01-03 17:00',
      false,
    ]);
    expect(p(afternoon, '2026-12-24 09:00')).toEqual([
      '2027-01-02 14:00',
      '2027-01-02 17:00',
      false,
    ]);
    expect(p(afternoon, '2027-01-08 17:00')).toBeNull();
    expect(p(weekendNights, '2027-01-03 12:00')).toEqual([
      '2027-01-08 22:00',
      '2027-01-09 02:00',
      false,
    ]);
  });

  it('days that follow each other are one period, with or without weekdays', () => {
    const end = (o: OfferTerms, at: string) => local(periodAt(o, dk(at))!.end);
    expect(end(twoDays, '2027-01-02 12:00')).toBe('2027-01-04 00:00');
    expect(end(offer({ weekdays: [1, 2, 3, 4, 5, 6, 7] }), '2027-01-03 12:00')).toBe(
      '2027-01-09 00:00',
    );
    // Saturday + Sunday, all day, over a week: this weekend only.
    expect(end(offer({ weekdays: [6, 7] }), '2027-01-02 12:00')).toBe('2027-01-04 00:00');
    // 18:00–24:00 and 00:00–02:00 join over midnight.
    expect(end(offer({ windows: hours('18:00-24:00', '00:00-02:00') }), '2027-01-02 19:00')).toBe(
      '2027-01-03 02:00',
    );
  });

  it('keeps the wall clock on the days the clocks change', () => {
    const spring = offer({
      startsOn: '2027-03-27',
      endsOn: '2027-03-29',
      windows: hours('14:00-17:00'),
    });
    for (const day of ['27', '28', '29']) {
      expect(on(spring, `2027-03-${day} 13:59`)).toBe(false);
      expect(on(spring, `2027-03-${day} 14:00`)).toBe(true);
      expect(on(spring, `2027-03-${day} 16:59`)).toBe(true);
      expect(on(spring, `2027-03-${day} 17:00`)).toBe(false);
    }
    // The spring night is an hour shorter, the autumn night an hour longer.
    const night = (date: string) =>
      periodAt(
        offer({ startsOn: date, endsOn: date, windows: hours('22:00-06:00') }),
        dk(`${date} 23:00`),
      )!;
    expect((night('2027-03-27').end - night('2027-03-27').start) / 3600_000).toBe(7);
    expect((night('2027-10-30').end - night('2027-10-30').start) / 3600_000).toBe(9);
    const autumnDay = offer({ startsOn: '2027-10-31', endsOn: '2027-10-31' });
    const p = periodAt(autumnDay, dk('2027-10-31 12:00'))!;
    expect((p.end - p.start) / 3600_000).toBe(25);
    // 02:15–02:45 does not exist on 28 March: it moves one hour on, as opening hours do.
    const gap = offer({
      startsOn: '2027-03-28',
      endsOn: '2027-03-29',
      windows: hours('02:15-02:45'),
    });
    expect(local(periodAt(gap, dk('2027-03-28 01:00'))!.start)).toBe('2027-03-28 03:15');
  });

  it('counts for nothing before it was created or after it was stopped', () => {
    const o = offer({
      createdAt: dk('2027-01-02 15:00').getTime(),
      stoppedAt: dk('2027-01-03 12:00').getTime(),
    });
    const price = (at: string) =>
      offersAt(book([o]), dk(at)).price(PIZZA, null, 8900)?.priceOre ?? 8900;
    expect(price('2027-01-02 14:59')).toBe(8900);
    expect(price('2027-01-02 15:00')).toBe(7120);
    expect(price('2027-01-03 11:59')).toBe(7120);
    expect(price('2027-01-03 12:00')).toBe(8900);
    expect(ranDuring(o)).toEqual({ start: o.createdAt, end: o.stoppedAt });
    expect(ranDuring(offer({ stoppedAt: dk('2027-01-01 12:00').getTime() }))).toBeNull();
  });
});

describe('the offer price', () => {
  const price = (o: Partial<OfferTerms>, normal = 8900, variant: string | null = null) =>
    discountedOre(offer(o), PIZZA, variant, normal);

  it('percent (half up to an øre), amount and new price', () => {
    expect(price({ percent: 20 })).toBe(7120);
    expect(price({ percent: 15 }, 8995)).toBe(8995 - 1349); // 1349.25
    expect(price({ percent: 50 }, 8995)).toBe(8995 - 4498); // 4497.5 → 4498
    expect(price({ percent: 33 }, 100)).toBe(67);
    expect(price({ kind: 'amount', percent: null, amountOre: 2000 })).toBe(6900);
    expect(
      price({
        kind: 'price',
        percent: null,
        items: [{ itemId: PIZZA, variantId: null, priceOre: 6900 }],
      }),
    ).toBe(6900);
  });

  it('never gives an item away, and never raises its price', () => {
    expect(price({ kind: 'amount', percent: null, amountOre: 8900 })).toBeNull();
    expect(price({ kind: 'amount', percent: null, amountOre: 10_000 })).toBeNull();
    expect(price({ percent: 99 }, 1)).toBeNull();
    expect(price({ percent: 20 }, 0)).toBeNull();
    // The menu price was lowered below the offer's new price: the menu price applies.
    const fixed = (priceOre: number) => ({
      kind: 'price' as const,
      percent: null,
      items: [{ itemId: PIZZA, variantId: null, priceOre }],
    });
    expect(price(fixed(8900))).toBeNull();
    expect(price(fixed(9900))).toBeNull();
  });

  it('sizes: percent and amount cover them all; a new price only the sizes it names', () => {
    expect(price({ percent: 10 }, 12_000, 'large')).toBe(10_800);
    const perSize = {
      kind: 'price' as const,
      percent: null,
      items: [
        { itemId: PIZZA, variantId: 'small', priceOre: 6900 },
        { itemId: PIZZA, variantId: 'large', priceOre: 9900 },
      ],
    };
    expect(price(perSize, 8900, 'small')).toBe(6900);
    expect(price(perSize, 12_000, 'large')).toBe(9900);
    expect(price(perSize, 15_000, 'family')).toBeNull();
    expect(price(perSize, 8900)).toBeNull();
  });

  it('does not touch other items', () => {
    expect(discountedOre(offer(), 'cola', null, 2500)).toBeNull();
  });

  it('overlapping offers: the lowest price wins, nothing adds up', () => {
    const twenty = offer({ percent: 20 });
    const thirty = offer({ percent: 30, windows: hours('14:00-17:00') });
    const b = book([thirty, twenty]);
    const at = (s: string) => offersAt(b, dk(s)).price(PIZZA, null, 10_000)!;
    expect(at('2027-01-02 13:00')).toMatchObject({ priceOre: 8000, offer: { id: twenty.id } });
    expect(at('2027-01-02 15:00')).toMatchObject({ priceOre: 7000, offer: { id: thirty.id } });
    expect(at('2027-01-02 17:00')).toMatchObject({ priceOre: 8000, offer: { id: twenty.id } });
    // The same price: the offer that lasts longer.
    const same = offer({ percent: 20, windows: hours('14:00-17:00') });
    expect(
      offersAt(book([same, twenty]), dk('2027-01-02 15:00')).price(PIZZA, null, 10_000)!.offer.id,
    ).toBe(twenty.id);
  });

  it('knows when a price changes next, and what starts later today', () => {
    const b = book([
      offer({ windows: hours('14:00-17:00') }),
      offer({ items: [{ itemId: 'cola', variantId: null, priceOre: null }], endsOn: '2027-01-03' }),
    ]);
    const next = (s: string) => {
      const d = offersAt(b, dk(s)).nextChangeAt;
      return d && local(d);
    };
    expect(next('2027-01-01 10:00')).toBe('2027-01-02 00:00');
    expect(next('2027-01-02 10:00')).toBe('2027-01-02 14:00');
    expect(next('2027-01-02 15:00')).toBe('2027-01-02 17:00');
    expect(next('2027-01-03 18:00')).toBe('2027-01-04 00:00');
    expect(next('2027-01-08 17:00')).toBeNull();

    const later = (s: string) => offersAt(b, dk(s)).laterToday(PIZZA, null, 8900);
    expect(later('2027-01-02 10:00')).toMatchObject({ priceOre: 7120 });
    expect(local(later('2027-01-02 10:00')!.startsAt)).toBe('2027-01-02 14:00');
    expect(later('2027-01-02 15:00')).toBeNull();
    expect(later('2027-01-02 18:00')).toBeNull(); // tomorrow
  });
});

describe('⚖️ the before price', () => {
  const o = offer({ percent: 20 });
  const before = (b: OfferBook, at = '2027-01-03 12:00', normal = 8900, terms = o) => {
    const price = discountedOre(terms, PIZZA, null, normal)!;
    return beforePriceOre(b, terms, PIZZA, null, price, normal, dk(at));
  };

  it('is the lowest price of the 30 days before the offer', () => {
    expect(before(book([o]))).toBe(8900);
    // Raised 10 days before: the old, lower price counts.
    const raised = [
      span(7900, '2026-06-01 00:00', '2026-12-23 00:00'),
      span(8900, '2026-12-23 00:00'),
    ];
    expect(before(book([o], raised))).toBe(7900);
    // Raised 40 days before: outside the 30 days.
    const earlier = [
      span(7900, '2026-06-01 00:00', '2026-11-20 00:00'),
      span(8900, '2026-11-20 00:00'),
    ];
    expect(before(book([o], earlier))).toBe(8900);
    // With 14 days (after legal advice) a price 20 days old no longer counts.
    const twenty = [
      span(7900, '2026-06-01 00:00', '2026-12-13 00:00'),
      span(8900, '2026-12-13 00:00'),
    ];
    expect(before(book([o], twenty, 30))).toBe(7900);
    expect(before(book([o], twenty, 14))).toBe(8900);
  });

  it('is not shown when the reduction is not real', () => {
    // Raised to 89 a week before, then "20 % off": 71.20 is no lower than what it was (69).
    const trick = [
      span(6900, '2026-06-01 00:00', '2026-12-26 00:00'),
      span(8900, '2026-12-26 00:00'),
    ];
    expect(before(book([o], trick))).toBeNull();
  });

  it('is not shown until 30 days of prices are on record', () => {
    expect(before(book([o], [span(8900, '2026-12-10 00:00')]))).toBeNull();
    expect(before(book([o], [span(8900, '2026-12-03 00:00')]))).toBe(8900);
    expect(before(book([o], [span(8900, '2026-12-03 00:01')]))).toBeNull();
    expect(before(book([o], []))).toBeNull();
  });

  it('counts the prices of earlier offers', () => {
    const earlier = offer({ percent: 20, startsOn: '2026-12-10', endsOn: '2026-12-16' });
    earlier.createdAt = dk('2026-12-09 12:00').getTime();
    // The same discount again within 30 days: 71.20 was the lowest price, so nothing is struck.
    expect(before(book([o, earlier]))).toBeNull();
    // A deeper discount now is a real reduction, from the earlier offer's price.
    const deeper = offer({ percent: 40 });
    expect(before(book([deeper, earlier]), undefined, 8900, deeper)).toBe(7120);
    // Stopped before it began, on other items, or long ago: does not count.
    const never = { ...earlier, stoppedAt: dk('2026-12-09 18:00').getTime() };
    expect(before(book([o, never]))).toBe(8900);
    const cola = { ...earlier, items: [{ itemId: 'cola', variantId: null, priceOre: null }] };
    expect(before(book([o, cola]))).toBe(8900);
    const old = { ...earlier, startsOn: '2026-10-01', endsOn: '2026-10-07' };
    old.createdAt = dk('2026-09-30 12:00').getTime();
    expect(before(book([o, old]))).toBe(8900);
    // Deleted halfway: it did set prices until then.
    const deleted = { ...earlier, stoppedAt: dk('2026-12-12 12:00').getTime() };
    expect(before(book([o, deleted]))).toBeNull();
  });

  it('an offer’s own price never lowers its own before price (one campaign)', () => {
    const daily = offer({ windows: hours('14:00-17:00') });
    expect(before(book([daily]), '2027-01-08 15:00', 8900, daily)).toBe(8900);
  });

  it('follows the menu price down, not up, while the offer runs', () => {
    const lowered = [
      span(8900, '2026-06-01 00:00', '2027-01-03 00:00'),
      span(7900, '2027-01-03 00:00'),
    ];
    expect(before(book([o], lowered), '2027-01-04 12:00', 7900)).toBe(7900);
    const raised = [
      span(8900, '2026-06-01 00:00', '2027-01-03 00:00'),
      span(9900, '2027-01-03 00:00'),
    ];
    expect(before(book([o], raised), '2027-01-04 12:00', 9900)).toBe(8900);
  });

  it('is shown for at most half as long as that price was used', () => {
    const long = offer({ percent: 20, startsOn: '2027-01-02', endsOn: '2027-03-01' });
    // 40 days on record before the offer: 20 days of "before".
    const b = book([long], [span(8900, '2026-11-23 00:00')]);
    expect(before(b, '2027-01-21 23:59', 8900, long)).toBe(8900);
    expect(before(b, '2027-01-22 00:01', 8900, long)).toBeNull();
    // The discount itself goes on.
    expect(offersAt(b, dk('2027-02-15 12:00')).price(PIZZA, null, 8900)).toMatchObject({
      priceOre: 7120,
      beforeOre: null,
    });
  });

  it('has its own history per size', () => {
    const large = priceKey(PIZZA, 'large');
    const b: OfferBook = {
      offers: [o],
      prices: { [large]: [span(12_000, '2026-06-01 00:00')] },
      beforeDays: 30,
    };
    const at = offersAt(b, dk('2027-01-02 12:00'));
    expect(at.price(PIZZA, 'large', 12_000)).toMatchObject({ priceOre: 9600, beforeOre: 12_000 });
    expect(at.price(PIZZA, 'small', 8900)).toMatchObject({ priceOre: 7120, beforeOre: null });
  });

  it('survives the menu cache: the book is plain JSON', () => {
    const b = book([offer({ windows: hours('22:00-02:00'), weekdays: [6] })]);
    const copy = JSON.parse(JSON.stringify(b)) as OfferBook;
    const at = dk('2027-01-03 01:00');
    expect(offersAt(copy, at).price(PIZZA, null, 8900)).toEqual(
      offersAt(b, at).price(PIZZA, null, 8900),
    );
  });
});

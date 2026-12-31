import type { OfferKind } from '../config/offers.js';
import { addDays, copenhagenToUtc, isoWeekdayOf, toCopenhagenParts } from '../utils/time.js';
import { intervalMinutes } from './hours.js';

/*
 * Timed offers (F42), pure and time-zone aware: is an offer on at an instant, what does an item
 * cost then, which before price may be shown (⚖️), and when does a price change next. Dates and
 * hours are Copenhagen wall-clock time; instants are Dates or epoch milliseconds. Everything here
 * is plain data, so a restaurant's offers can sit in the menu cache and be judged per request:
 * no job changes prices.
 */

export interface OfferTerms {
  id: string;
  nameDa: string;
  nameEn: string | null;
  kind: OfferKind;
  percent: number | null;
  amountOre: number | null;
  startsOn: string; // YYYY-MM-DD, included
  endsOn: string; // YYYY-MM-DD, included
  /** ISO weekdays; null = every day. */
  weekdays: number[] | null;
  /** Daily hours "HH:mm"; empty = all day. */
  windows: { from: string; until: string }[];
  combineWithCoupons: boolean;
  items: { itemId: string; variantId: string | null; priceOre: number | null }[];
  /** Epoch ms; the offer counts for nothing before it existed or after it was paused or deleted. */
  createdAt: number;
  stoppedAt: number | null;
}

/** A normal price and when it applied (epoch ms); `until` null = today's price. */
export interface PriceSpan {
  priceOre: number;
  from: number;
  until: number | null;
}

/** Everything needed to price items that may be on offer. */
export interface OfferBook {
  /** Current, coming and (for before prices) earlier offers. */
  offers: OfferTerms[];
  /** Normal prices per `priceKey`, oldest first. */
  prices: Record<string, PriceSpan[]>;
  /** ⚖️ Days before an offer whose lowest price is the before price. */
  beforeDays: number;
}

export const NO_OFFERS: OfferBook = { offers: [], prices: {}, beforeDays: 30 };

export const priceKey = (itemId: string, variantId: string | null) =>
  variantId ? `${itemId}:${variantId}` : itemId;

const DAY = 1440;
interface Period {
  start: number;
  end: number;
}

// ---------- when ----------

/** The offer's hours that begin on `date` (none when that day is not part of it). */
function dayPeriods(o: OfferTerms, date: string): Period[] {
  if (date < o.startsOn || date > o.endsOn) return [];
  if (o.weekdays && !o.weekdays.includes(isoWeekdayOf(date))) return [];
  const hours = o.windows.length
    ? o.windows.map((w) => intervalMinutes(w.from, w.until))
    : ([[0, DAY]] as [number, number][]);
  return (
    hours
      .map(([from, until]) => ({
        start: copenhagenToUtc(date, from).getTime(),
        end: copenhagenToUtc(date, until).getTime(),
      }))
      // 02:00–03:00 does not exist on the spring-forward day.
      .filter((p) => p.end > p.start)
      .sort((a, b) => a.start - b.start)
  );
}

/**
 * The offer's current period at `at`, else its next one; null when it is over. Periods that
 * follow each other without a gap (all day, several days) are one: the end is the real end.
 */
export function periodAt(o: OfferTerms, at: Date): (Period & { running: boolean }) | null {
  const t = at.getTime();
  let found: Period | null = null;
  // Yesterday's hours may still run after midnight.
  let date = addDays(toCopenhagenParts(at).date, -1);
  if (date < o.startsOn) date = o.startsOn;
  if (!o.windows.length && !o.weekdays) {
    // All day, every day: one period, no need to walk the days.
    const start = copenhagenToUtc(o.startsOn, 0).getTime();
    const end = copenhagenToUtc(o.endsOn, DAY).getTime();
    return t < end ? { start, end, running: t >= start } : null;
  }
  for (; date <= o.endsOn; date = addDays(date, 1)) {
    const periods = dayPeriods(o, date);
    for (const p of periods) {
      if (!found) {
        if (p.end > t) found = { ...p };
      } else if (p.start <= found.end) {
        found.end = Math.max(found.end, p.end);
      } else {
        return { ...found, running: t >= found.start };
      }
    }
    // A day without anything joining on ends the period (later days cannot touch it).
    if (found && found.end < copenhagenToUtc(date, DAY).getTime()) break;
  }
  return found && { ...found, running: t >= found.start };
}

/** From when to when the offer has set prices; null when it was stopped before it began. */
export function ranDuring(o: OfferTerms): Period | null {
  const first = periodAt(o, copenhagenToUtc(o.startsOn, 0));
  if (!first) return null;
  const lastDay = Math.max(DAY, ...o.windows.map((w) => intervalMinutes(w.from, w.until)[1]));
  const start = Math.max(first.start, o.createdAt);
  const end = Math.min(copenhagenToUtc(o.endsOn, lastDay).getTime(), o.stoppedAt ?? Infinity);
  return end > start ? { start, end } : null;
}

/** Do two offers ever run at the same moment? */
export function runTogether(a: OfferTerms, b: OfferTerms): boolean {
  const first = a.startsOn > b.startsOn ? a.startsOn : b.startsOn;
  const last = a.endsOn < b.endsOn ? a.endsOn : b.endsOn;
  // A day earlier: hours after midnight belong to the day they began.
  for (let date = addDays(first, -1); date <= addDays(last, 1); date = addDays(date, 1)) {
    const near = [addDays(date, -1), date].flatMap((d) => dayPeriods(b, d));
    if (dayPeriods(a, date).some((p) => near.some((q) => p.start < q.end && q.start < p.end))) {
      return true;
    }
    // …and the other way round: a's night into b's next day.
    const mine = [addDays(date, -1), date].flatMap((d) => dayPeriods(a, d));
    if (dayPeriods(b, date).some((p) => mine.some((q) => p.start < q.end && q.start < p.end))) {
      return true;
    }
  }
  return false;
}

/** The offer's periods day by day, for checking them against the opening hours. */
export const periodsOn = (o: OfferTerms, date: string): Period[] => dayPeriods(o, date);

// ---------- how much ----------

/** Rows of an offer by `priceKey`, so many items can be priced without searching. */
const rowsOf = (o: OfferTerms) =>
  new Map(o.items.map((r) => [priceKey(r.itemId, r.variantId), r] as const));

/**
 * The price an offer gives; null when it does not cover the item, or would not lower its price
 * (or give it away). Percentages round half up to a whole øre.
 */
function offerPriceOre(
  o: Pick<OfferTerms, 'kind' | 'percent' | 'amountOre'>,
  rows: ReturnType<typeof rowsOf>,
  itemId: string,
  variantId: string | null,
  normalOre: number,
): number | null {
  // A new price belongs to one size; percent and amount rows cover every size of the item.
  const row = rows.get(priceKey(itemId, variantId)) ?? (o.kind !== 'price' && rows.get(itemId));
  if (!row) return null;
  const price =
    o.kind === 'percent'
      ? normalOre - Math.floor((normalOre * o.percent! * 2 + 100) / 200)
      : o.kind === 'amount'
        ? normalOre - o.amountOre!
        : row.priceOre!;
  return price > 0 && price < normalOre ? price : null;
}

export const discountedOre = (
  o: OfferTerms,
  itemId: string,
  variantId: string | null,
  normalOre: number,
) => offerPriceOre(o, rowsOf(o), itemId, variantId, normalOre);

/**
 * ⚖️ The price that may be shown as "before" while `offer` runs (BEK 2292/2021 § 9 a): the lowest
 * price anyone could pay in the `beforeDays` days before the offer's first day, earlier offers
 * included, and never above a normal price used since. Null, so nothing is struck through, when
 *  - the prices of those days are not all known,
 *  - the offer has run for more than half as long as that price was used before it, or
 *  - it would not be above the offer's own price.
 */
export function beforePriceOre(
  book: OfferBook,
  offer: OfferTerms,
  itemId: string,
  variantId: string | null,
  priceOre: number,
  normalOre: number,
  at: Date,
): number | null {
  const before = beforePrice(book, offer, itemId, variantId, priceOre, normalOre);
  return before.ore !== null && at.getTime() < before.until ? before.ore : null;
}

/** The before price and until when it may be shown, or why there is none. */
export function beforePrice(
  book: OfferBook,
  offer: OfferTerms,
  itemId: string,
  variantId: string | null,
  priceOre: number,
  normalOre: number,
): { ore: number; until: number } | { ore: null; reason: 'HISTORY' | 'NOT_LOWER' } {
  const spans = book.prices[priceKey(itemId, variantId)] ?? [];
  const start = copenhagenToUtc(offer.startsOn, 0).getTime();
  const since = copenhagenToUtc(addDays(offer.startsOn, -book.beforeDays), 0).getTime();
  if (!spans.length || spans[0]!.from > since) return { ore: null, reason: 'HISTORY' };

  /** Every price used before the offer, with the last moment it was used. */
  const used: { priceOre: number; until: number }[] = spans
    .filter((s) => s.from < start)
    .map((s) => ({ priceOre: s.priceOre, until: Math.min(s.until ?? start, start) }));
  for (const other of book.offers) {
    if (other.id === offer.id) continue;
    const ran = ranDuring(other);
    if (!ran || ran.start >= start) continue;
    const rows = rowsOf(other);
    for (const s of spans) {
      const from = Math.max(s.from, ran.start);
      const until = Math.min(s.until ?? start, ran.end, start);
      if (until <= from) continue;
      const price = offerPriceOre(other, rows, itemId, variantId, s.priceOre);
      if (price !== null) used.push({ priceOre: price, until });
    }
  }

  const before = Math.min(
    normalOre,
    ...used.filter((u) => u.until > since).map((u) => u.priceOre),
    ...spans.filter((s) => (s.until ?? Infinity) > start).map((s) => s.priceOre),
  );
  if (before <= priceOre) return { ore: null, reason: 'NOT_LOWER' };
  // How long nothing was cheaper than the before price, up to the offer.
  const lastCheaper = Math.max(
    spans[0]!.from,
    ...used.filter((u) => u.priceOre < before).map((u) => u.until),
  );
  return { ore: before, until: start + (start - lastCheaper) / 2 };
}

// ---------- at one moment ----------

export interface OfferPrice {
  offer: OfferTerms;
  /** What the item costs now, and without the offer. */
  priceOre: number;
  normalOre: number;
  /** ⚖️ The before price that may be shown; null = show none. */
  beforeOre: number | null;
  startsAt: Date;
  endsAt: Date;
}

/** A book at one instant. Offers are judged once; then any number of items can be priced. */
export function offersAt(book: OfferBook, at: Date) {
  const t = at.getTime();
  const known = book.offers
    .filter((o) => o.createdAt <= t && (o.stoppedAt === null || t < o.stoppedAt))
    .flatMap((offer) => {
      const period = periodAt(offer, at);
      return period ? [{ offer, ...period, rows: rowsOf(offer) }] : [];
    });
  const running = known.filter((o) => o.running);
  const { date: today } = toCopenhagenParts(at);
  const laterToday = known.filter(
    (o) => !o.running && toCopenhagenParts(new Date(o.start)).date === today,
  );

  const best = (
    candidates: typeof known,
    itemId: string,
    variantId: string | null,
    normalOre: number,
  ): OfferPrice | null => {
    let found: { priceOre: number; from: (typeof known)[number] } | null = null;
    for (const c of candidates) {
      const priceOre = offerPriceOre(c.offer, c.rows, itemId, variantId, normalOre);
      if (priceOre === null) continue;
      // Offers never add up: the lowest price wins; at the same price the one that lasts longest.
      if (
        !found ||
        priceOre < found.priceOre ||
        (priceOre === found.priceOre && c.end > found.from.end)
      ) {
        found = { priceOre, from: c };
      }
    }
    return (
      found && {
        offer: found.from.offer,
        priceOre: found.priceOre,
        normalOre,
        beforeOre: beforePriceOre(
          book,
          found.from.offer,
          itemId,
          variantId,
          found.priceOre,
          normalOre,
          at,
        ),
        startsAt: new Date(found.from.start),
        endsAt: new Date(found.from.end),
      }
    );
  };

  /** Whenever an offer starts or ends, a price may change. */
  const changes = known.map((o) => (o.running ? o.end : o.start));
  return {
    /** Whether any offer is running. */
    any: running.length > 0,
    /** The offer price of an item (or size) now; null = its normal price applies. */
    price: (itemId: string, variantId: string | null, normalOre: number) =>
      best(running, itemId, variantId, normalOre),
    /** The best offer that starts later today (Copenhagen), for "Tilbud i dag kl. 14–17". */
    laterToday: (itemId: string, variantId: string | null, normalOre: number) =>
      best(laterToday, itemId, variantId, normalOre),
    /** When menus must be fetched again; null = no offer will start or end. */
    nextChangeAt: changes.length ? new Date(Math.min(...changes)) : null,
  };
}

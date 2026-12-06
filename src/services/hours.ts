import type { HoursService } from '../models/hours.js';
import type { RestaurantStatus } from '../models/merchants.js';
import {
  addDays,
  copenhagenToUtc,
  isoWeekdayOf,
  parseHm,
  toCopenhagenParts,
} from '../utils/time.js';

/**
 * Opening-hours logic (F06 §3), pure and time-zone aware. Times are Copenhagen wall-clock "HH:mm";
 * instants are UTC Dates. Everything here is table-tested, including DST days.
 */

export type Service = 'delivery' | 'pickup';
export const SERVICES: readonly Service[] = ['delivery', 'pickup'];

export interface WeeklyInterval {
  weekday: number; // ISO 1–7
  service: HoursService;
  opensAt: string; // HH:mm (or HH:mm:ss from the DB)
  closesAt: string;
}

export interface SpecialEntry {
  date: string; // YYYY-MM-DD
  service: HoursService;
  closed: boolean;
  opensAt: string | null;
  closesAt: string | null;
}

export class HoursValidationError extends Error {
  constructor(
    public readonly code: 'HOURS_OVERLAP' | 'INVALID_INTERVAL' | 'SPECIAL_HOURS_CONFLICT',
    message: string,
    public readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'HoursValidationError';
  }
}

const DAY = 1440;
const applies = (s: HoursService, service: Service) => s === 'all' || s === service;
const hm = (t: string) => t.slice(0, 5);

/**
 * Minutes after the opening day's midnight. A closing time not after the opening time crosses
 * midnight (17:00–02:00 → 1020–1560). 00:00–00:00 and 00:00–24:00 mean all day.
 */
export function intervalMinutes(opensAt: string, closesAt: string): [number, number] {
  const start = parseHm(hm(opensAt));
  let end = parseHm(hm(closesAt));
  if (end <= start) end += DAY;
  return [start, end];
}

function assertInterval(opensAt: string, closesAt: string, where: Record<string, unknown>) {
  const start = parseHm(hm(opensAt));
  const end = parseHm(hm(closesAt));
  if (start >= DAY)
    throw new HoursValidationError('INVALID_INTERVAL', 'Opening time must be before 24:00', where);
  if (start === end && !(start === 0)) {
    throw new HoursValidationError(
      'INVALID_INTERVAL',
      'Opening and closing time are the same',
      where,
    );
  }
}

function findOverlap(ranges: { range: [number, number]; ref: unknown }[]) {
  const sorted = [...ranges].sort((a, b) => a.range[0] - b.range[0]);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i]!.range[0] < sorted[i - 1]!.range[1]) return [sorted[i - 1]!.ref, sorted[i]!.ref];
  }
  return null;
}

/** Weekly hours: intervals of the same service may not overlap, also across midnight and Sunday→Monday. */
export function validateWeekly(rows: readonly WeeklyInterval[]): void {
  rows.forEach((r, index) => assertInterval(r.opensAt, r.closesAt, { index }));
  for (const service of SERVICES) {
    const ranges: { range: [number, number]; ref: unknown }[] = [];
    rows.forEach((r, index) => {
      if (!applies(r.service, service)) return;
      const [s, e] = intervalMinutes(r.opensAt, r.closesAt);
      const base = (r.weekday - 1) * DAY;
      const week = 7 * DAY;
      ranges.push({ range: [base + s, Math.min(base + e, week)], ref: index });
      // Sunday night spilling into Monday morning.
      if (base + e > week) ranges.push({ range: [0, base + e - week], ref: index });
    });
    const overlap = findOverlap(ranges);
    if (overlap) {
      throw new HoursValidationError('HOURS_OVERLAP', `Opening hours overlap (${service})`, {
        service,
        rows: overlap,
      });
    }
  }
}

/** Special hours of one date: per service either one "closed" entry or non-overlapping intervals. */
export function validateSpecialDate(entries: readonly SpecialEntry[]): void {
  entries.forEach((e, index) => {
    if (!e.closed) assertInterval(e.opensAt!, e.closesAt!, { index });
  });
  for (const service of SERVICES) {
    const relevant = entries.filter((e) => applies(e.service, service));
    if (relevant.some((e) => e.closed) && relevant.length > 1) {
      throw new HoursValidationError(
        'SPECIAL_HOURS_CONFLICT',
        `A closed day cannot also have opening hours (${service})`,
        { service },
      );
    }
    const overlap = findOverlap(
      relevant
        .filter((e) => !e.closed)
        .map((e, index) => ({ range: intervalMinutes(e.opensAt!, e.closesAt!), ref: index })),
    );
    if (overlap) {
      throw new HoursValidationError('HOURS_OVERLAP', `Special hours overlap (${service})`, {
        service,
      });
    }
  }
}

/** Intervals of one opening day for one service, in minutes after that day's midnight. */
function dayIntervals(
  date: string,
  service: Service,
  weekly: readonly WeeklyInterval[],
  specials: readonly SpecialEntry[],
): [number, number][] {
  const overrides = specials.filter((s) => s.date === date && applies(s.service, service));
  if (overrides.length > 0) {
    return overrides.filter((s) => !s.closed).map((s) => intervalMinutes(s.opensAt!, s.closesAt!));
  }
  const weekday = isoWeekdayOf(date);
  return weekly
    .filter((w) => w.weekday === weekday && applies(w.service, service))
    .map((w) => intervalMinutes(w.opensAt, w.closesAt));
}

export interface Interval {
  start: Date;
  end: Date;
}

/** Concrete UTC intervals for opening days [fromDate, fromDate + days), merged when they touch. */
export function concreteIntervals(
  service: Service,
  fromDate: string,
  days: number,
  weekly: readonly WeeklyInterval[],
  specials: readonly SpecialEntry[],
): Interval[] {
  const raw: Interval[] = [];
  for (let i = 0; i < days; i++) {
    const date = addDays(fromDate, i);
    for (const [s, e] of dayIntervals(date, service, weekly, specials)) {
      raw.push({ start: copenhagenToUtc(date, s), end: copenhagenToUtc(date, e) });
    }
  }
  raw.sort((a, b) => a.start.getTime() - b.start.getTime());
  const merged: Interval[] = [];
  for (const interval of raw) {
    const last = merged.at(-1);
    if (last && interval.start <= last.end) {
      if (interval.end > last.end) last.end = interval.end;
    } else {
      merged.push({ ...interval });
    }
  }
  return merged;
}

export interface ServiceStatus {
  open: boolean;
  /** ASAP orders possible now (open, not paused, before the last-order cutoff). */
  acceptingOrders: boolean;
  closesAt: Date | null;
  lastOrderAt: Date | null;
  nextOpenAt: Date | null;
}

export function serviceStatus(
  service: Service,
  at: Date,
  weekly: readonly WeeklyInterval[],
  specials: readonly SpecialEntry[],
  lastOrderMinutes: number,
): ServiceStatus {
  const today = toCopenhagenParts(at).date;
  // Yesterday's late intervals can still be running; look 8 days ahead for the next opening.
  const intervals = concreteIntervals(service, addDays(today, -1), 9, weekly, specials);
  const current = intervals.find((i) => i.start <= at && at < i.end);
  if (current) {
    const lastOrderAt = new Date(current.end.getTime() - lastOrderMinutes * 60_000);
    return {
      open: true,
      acceptingOrders: at < lastOrderAt,
      closesAt: current.end,
      lastOrderAt,
      nextOpenAt: null,
    };
  }
  const next = intervals.find((i) => i.start > at);
  return {
    open: false,
    acceptingOrders: false,
    closesAt: null,
    lastOrderAt: null,
    nextOpenAt: next?.start ?? null,
  };
}

export interface StatusInput {
  status: RestaurantStatus;
  deliveryEnabled: boolean;
  pickupEnabled: boolean;
  pausedUntil: Date | null;
  lastOrderMinutes: number;
}

export interface RestaurantStatusResult {
  visible: boolean;
  state: 'open' | 'closed' | 'paused' | 'hidden';
  /** Set for a timed busy pause; null when paused indefinitely (status "paused"). */
  pausedUntil: Date | null;
  delivery: ServiceStatus | null;
  pickup: ServiceStatus | null;
  nextOpenAt: Date | null;
}

/** F06 §3 status computation, in Europe/Copenhagen. */
export function computeStatus(
  restaurant: StatusInput,
  weekly: readonly WeeklyInterval[],
  specials: readonly SpecialEntry[],
  at: Date = new Date(),
): RestaurantStatusResult {
  if (restaurant.status === 'draft' || restaurant.status === 'suspended') {
    return {
      visible: false,
      state: 'hidden',
      pausedUntil: null,
      delivery: null,
      pickup: null,
      nextOpenAt: null,
    };
  }
  const timedPause =
    restaurant.pausedUntil && restaurant.pausedUntil > at ? restaurant.pausedUntil : null;
  const paused = restaurant.status === 'paused' || timedPause !== null;

  const compute = (service: Service, enabled: boolean): ServiceStatus | null => {
    if (!enabled) return null;
    const s = serviceStatus(service, at, weekly, specials, restaurant.lastOrderMinutes);
    return paused ? { ...s, acceptingOrders: false } : s;
  };
  const delivery = compute('delivery', restaurant.deliveryEnabled);
  const pickup = compute('pickup', restaurant.pickupEnabled);
  const services = [delivery, pickup].filter((s): s is ServiceStatus => s !== null);

  const nextOpenAt =
    services
      .map((s) => s.nextOpenAt)
      .filter((d): d is Date => d !== null)
      .sort((a, b) => a.getTime() - b.getTime())[0] ?? null;

  let state: RestaurantStatusResult['state'] = 'closed';
  if (paused) state = 'paused';
  else if (services.some((s) => s.acceptingOrders)) state = 'open';

  return {
    visible: true,
    state,
    pausedUntil: restaurant.status === 'paused' ? null : timedPause,
    delivery,
    pickup,
    nextOpenAt,
  };
}

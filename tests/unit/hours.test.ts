import { describe, expect, it } from 'vitest';
import {
  computeStatus,
  concreteIntervals,
  HoursValidationError,
  serviceStatus,
  validateSpecialDate,
  validateWeekly,
  type SpecialEntry,
  type StatusInput,
  type WeeklyInterval,
} from '../../src/services/hours.js';
import { copenhagenToUtc } from '../../src/utils/time.js';

/** Copenhagen wall-clock → instant, for readable test cases. */
const cph = (date: string, time: string) => {
  const [h, m] = time.split(':').map(Number) as [number, number];
  return copenhagenToUtc(date, h * 60 + m);
};
const iso = (d: Date | null | undefined) => d?.toISOString() ?? null;

// 2026-12-07 is a Monday. Every day 11:00–21:30; Fri/Sat late 17:00–02:00 extra for delivery.
const weekly: WeeklyInterval[] = [
  ...[1, 2, 3, 4, 5, 6, 7].map((weekday) => ({
    weekday,
    service: 'all' as const,
    opensAt: '11:00',
    closesAt: '21:30',
  })),
  { weekday: 5, service: 'delivery', opensAt: '22:00', closesAt: '02:00' },
  { weekday: 6, service: 'delivery', opensAt: '22:00', closesAt: '02:00' },
];

const live: StatusInput = {
  status: 'live',
  deliveryEnabled: true,
  pickupEnabled: true,
  pausedUntil: null,
  lastOrderMinutes: 15,
};

describe('copenhagenToUtc', () => {
  it('handles winter, summer and DST transition days', () => {
    expect(iso(cph('2026-12-07', '12:00'))).toBe('2026-12-07T11:00:00.000Z'); // CET +1
    expect(iso(cph('2026-07-01', '12:00'))).toBe('2026-07-01T10:00:00.000Z'); // CEST +2
    // Spring forward (29 Mar 2026): 02:30 does not exist → 03:30 CEST.
    expect(iso(cph('2026-03-29', '02:30'))).toBe('2026-03-29T01:30:00.000Z');
    expect(iso(cph('2026-03-29', '03:00'))).toBe('2026-03-29T01:00:00.000Z');
    // Fall back (25 Oct 2026): 02:30 happens twice → the later (CET) one.
    expect(iso(cph('2026-10-25', '02:30'))).toBe('2026-10-25T01:30:00.000Z');
    expect(iso(copenhagenToUtc('2026-12-07', 24 * 60))).toBe('2026-12-07T23:00:00.000Z');
  });
});

describe('serviceStatus', () => {
  const cases: [string, Date, 'delivery' | 'pickup', Partial<ReturnType<typeof serviceStatus>>][] =
    [
      [
        'before opening',
        cph('2026-12-07', '10:59'),
        'pickup',
        { open: false, nextOpenAt: cph('2026-12-07', '11:00') },
      ],
      ['at opening', cph('2026-12-07', '11:00'), 'pickup', { open: true, acceptingOrders: true }],
      [
        'before last order',
        cph('2026-12-07', '21:14'),
        'pickup',
        { open: true, acceptingOrders: true },
      ],
      [
        'after last-order cutoff',
        cph('2026-12-07', '21:15'),
        'pickup',
        { open: true, acceptingOrders: false, closesAt: cph('2026-12-07', '21:30') },
      ],
      [
        'at closing',
        cph('2026-12-07', '21:30'),
        'pickup',
        { open: false, nextOpenAt: cph('2026-12-08', '11:00') },
      ],
      // Friday late delivery 22:00–02:00 belongs to Friday; Saturday 01:00 is still open.
      [
        'friday late delivery',
        cph('2026-12-11', '23:30'),
        'delivery',
        { open: true, closesAt: cph('2026-12-12', '02:00') },
      ],
      [
        'saturday 01:00 (friday opening)',
        cph('2026-12-12', '01:00'),
        'delivery',
        { open: true, closesAt: cph('2026-12-12', '02:00') },
      ],
      [
        'pickup has no late hours',
        cph('2026-12-11', '23:30'),
        'pickup',
        { open: false, nextOpenAt: cph('2026-12-12', '11:00') },
      ],
      ['sunday→monday spill', cph('2026-12-14', '01:00'), 'delivery', { open: false }],
    ];
  it.each(cases)('%s', (_name, at, service, expected) => {
    const result = serviceStatus(service, at, weekly, [], 15);
    for (const [key, value] of Object.entries(expected)) {
      const actual = result[key as keyof typeof result];
      expect(value instanceof Date ? iso(actual as Date) : actual, key).toEqual(
        value instanceof Date ? iso(value) : value,
      );
    }
  });
});

describe('special hours', () => {
  const christmasEve: SpecialEntry[] = [
    { date: '2026-12-24', service: 'all', closed: true, opensAt: null, closesAt: null },
  ];
  const newYear: SpecialEntry[] = [
    { date: '2026-12-31', service: 'pickup', closed: false, opensAt: '12:00', closesAt: '16:00' },
  ];

  it('a closed day overrides the weekly hours', () => {
    const s = serviceStatus('pickup', cph('2026-12-24', '13:00'), weekly, christmasEve, 15);
    expect(s.open).toBe(false);
    expect(iso(s.nextOpenAt)).toBe(iso(cph('2026-12-25', '11:00')));
  });

  it('custom intervals replace the weekly hours for that service only', () => {
    expect(serviceStatus('pickup', cph('2026-12-31', '17:00'), weekly, newYear, 15).open).toBe(
      false,
    );
    expect(serviceStatus('pickup', cph('2026-12-31', '13:00'), weekly, newYear, 15).open).toBe(
      true,
    );
    expect(serviceStatus('delivery', cph('2026-12-31', '17:00'), weekly, newYear, 15).open).toBe(
      true,
    );
  });

  it('closing a Saturday does not cut Friday night’s opening that runs past midnight', () => {
    const closedSat: SpecialEntry[] = [
      { date: '2026-12-12', service: 'all', closed: true, opensAt: null, closesAt: null },
    ];
    expect(serviceStatus('delivery', cph('2026-12-12', '01:00'), weekly, closedSat, 15).open).toBe(
      true,
    );
    expect(serviceStatus('delivery', cph('2026-12-12', '12:00'), weekly, closedSat, 15).open).toBe(
      false,
    );
  });
});

describe('DST days', () => {
  const late: WeeklyInterval[] = [
    { weekday: 6, service: 'all', opensAt: '20:00', closesAt: '04:00' },
  ];

  it('spring forward: Saturday 20:00 → Sunday 04:00 lasts 7 real hours', () => {
    const [interval] = concreteIntervals('pickup', '2026-03-28', 1, late, []);
    expect(iso(interval!.start)).toBe('2026-03-28T19:00:00.000Z');
    expect(iso(interval!.end)).toBe('2026-03-29T02:00:00.000Z');
    expect(serviceStatus('pickup', new Date('2026-03-29T01:15:00Z'), late, [], 0).open).toBe(true); // 03:15 CEST
  });

  it('fall back: Saturday 20:00 → Sunday 04:00 lasts 9 real hours', () => {
    const [interval] = concreteIntervals('pickup', '2026-10-24', 1, late, []);
    expect(iso(interval!.start)).toBe('2026-10-24T18:00:00.000Z');
    expect(iso(interval!.end)).toBe('2026-10-25T03:00:00.000Z');
    expect(serviceStatus('pickup', new Date('2026-10-25T00:30:00Z'), late, [], 0).open).toBe(true); // 02:30 CEST
    expect(serviceStatus('pickup', new Date('2026-10-25T01:30:00Z'), late, [], 0).open).toBe(true); // 02:30 CET
  });

  it('normal daytime hours on DST days', () => {
    const day: WeeklyInterval[] = [
      { weekday: 7, service: 'all', opensAt: '11:00', closesAt: '21:00' },
    ];
    const spring = serviceStatus('pickup', cph('2026-03-29', '20:59'), day, [], 0);
    expect(spring.open).toBe(true);
    expect(iso(spring.closesAt)).toBe('2026-03-29T19:00:00.000Z');
    const autumn = serviceStatus('pickup', cph('2026-10-25', '20:59'), day, [], 0);
    expect(iso(autumn.closesAt)).toBe('2026-10-25T20:00:00.000Z');
  });
});

describe('merging', () => {
  it('treats 23:00–24:00 + 00:00–02:00 as one opening', () => {
    const rows: WeeklyInterval[] = [
      { weekday: 1, service: 'all', opensAt: '23:00', closesAt: '24:00' },
      { weekday: 2, service: 'all', opensAt: '00:00', closesAt: '02:00' },
    ];
    const s = serviceStatus('pickup', cph('2026-12-07', '23:30'), rows, [], 0);
    expect(iso(s.closesAt)).toBe(iso(cph('2026-12-08', '02:00')));
  });
});

describe('computeStatus', () => {
  const at = cph('2026-12-07', '12:00');

  it('hides drafts and suspended restaurants', () => {
    expect(computeStatus({ ...live, status: 'draft' }, weekly, [], at)).toMatchObject({
      visible: false,
      state: 'hidden',
    });
    expect(computeStatus({ ...live, status: 'suspended' }, weekly, [], at).visible).toBe(false);
  });

  it('is open when a service accepts orders', () => {
    const s = computeStatus(live, weekly, [], at);
    expect(s.state).toBe('open');
    expect(s.delivery?.acceptingOrders).toBe(true);
  });

  it('a timed pause stops ASAP orders until it ends', () => {
    const pausedUntil = new Date(at.getTime() + 30 * 60_000);
    const s = computeStatus({ ...live, pausedUntil }, weekly, [], at);
    expect(s).toMatchObject({ state: 'paused', pausedUntil });
    expect(s.delivery).toMatchObject({ open: true, acceptingOrders: false });
    expect(
      computeStatus({ ...live, pausedUntil }, weekly, [], new Date(pausedUntil.getTime() + 1))
        .state,
    ).toBe('open');
  });

  it('status "paused" is an indefinite pause', () => {
    expect(computeStatus({ ...live, status: 'paused' }, weekly, [], at)).toMatchObject({
      state: 'paused',
      pausedUntil: null,
    });
  });

  it('omits disabled services and reports the next opening', () => {
    const night = cph('2026-12-07', '23:00');
    const s = computeStatus({ ...live, deliveryEnabled: false }, weekly, [], night);
    expect(s.delivery).toBeNull();
    expect(s.state).toBe('closed');
    expect(iso(s.nextOpenAt)).toBe(iso(cph('2026-12-08', '11:00')));
  });
});

describe('validation', () => {
  const expectCode = (fn: () => void, code: string) => {
    try {
      fn();
      throw new Error('expected an error');
    } catch (err) {
      expect(err).toBeInstanceOf(HoursValidationError);
      expect((err as HoursValidationError).code).toBe(code);
    }
  };

  it('rejects overlaps, also across midnight, the week boundary and "all"', () => {
    expect(() => validateWeekly(weekly)).not.toThrow();
    expectCode(
      () =>
        validateWeekly([
          { weekday: 1, service: 'all', opensAt: '11:00', closesAt: '15:00' },
          { weekday: 1, service: 'pickup', opensAt: '14:00', closesAt: '18:00' },
        ]),
      'HOURS_OVERLAP',
    );
    expectCode(
      () =>
        validateWeekly([
          { weekday: 5, service: 'all', opensAt: '17:00', closesAt: '02:00' },
          { weekday: 6, service: 'all', opensAt: '01:00', closesAt: '05:00' },
        ]),
      'HOURS_OVERLAP',
    );
    expectCode(
      () =>
        validateWeekly([
          { weekday: 7, service: 'all', opensAt: '20:00', closesAt: '03:00' },
          { weekday: 1, service: 'all', opensAt: '02:00', closesAt: '05:00' },
        ]),
      'HOURS_OVERLAP',
    );
    expect(() =>
      validateWeekly([
        { weekday: 1, service: 'delivery', opensAt: '11:00', closesAt: '15:00' },
        { weekday: 1, service: 'pickup', opensAt: '11:00', closesAt: '15:00' },
      ]),
    ).not.toThrow();
  });

  it('rejects empty intervals but allows all-day', () => {
    expectCode(
      () => validateWeekly([{ weekday: 1, service: 'all', opensAt: '10:00', closesAt: '10:00' }]),
      'INVALID_INTERVAL',
    );
    expect(() =>
      validateWeekly([{ weekday: 1, service: 'all', opensAt: '00:00', closesAt: '24:00' }]),
    ).not.toThrow();
  });

  it('special dates: closed is exclusive per service', () => {
    expectCode(
      () =>
        validateSpecialDate([
          { date: '2026-12-24', service: 'all', closed: true, opensAt: null, closesAt: null },
          {
            date: '2026-12-24',
            service: 'pickup',
            closed: false,
            opensAt: '10:00',
            closesAt: '12:00',
          },
        ]),
      'SPECIAL_HOURS_CONFLICT',
    );
    expect(() =>
      validateSpecialDate([
        { date: '2026-12-24', service: 'delivery', closed: true, opensAt: null, closesAt: null },
        {
          date: '2026-12-24',
          service: 'pickup',
          closed: false,
          opensAt: '10:00',
          closesAt: '12:00',
        },
      ]),
    ).not.toThrow();
  });
});

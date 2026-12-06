import { describe, expect, it } from 'vitest';
import { redactUrl } from '../../src/middlewares/httpLogger.js';
import {
  compareCards,
  estimateEta,
  type DiscoveryCard,
} from '../../src/services/discovery.service.js';
import {
  discoveryQuery,
  encodeCursor,
  restaurantDetailQuery,
  searchQuery,
} from '../../src/validators/discovery.validators.js';

describe('ETA (F11 §3)', () => {
  it('delivery = prep + zone extra + distance at 15 km/h, rounded up to 5, 10-minute range', () => {
    expect(estimateEta('delivery', 20, 1000)).toEqual({ etaMin: 25, etaMax: 35 }); // 24 → 25
    expect(estimateEta('delivery', 20, 0)).toEqual({ etaMin: 20, etaMax: 30 });
    expect(estimateEta('delivery', 20, 4000, 10)).toEqual({ etaMin: 50, etaMax: 60 }); // 46
    expect(estimateEta('delivery', 20, 2500, 5)).toEqual({ etaMin: 35, etaMax: 45 }); // exactly 35
  });

  it('pickup = prep time only; never below 5 minutes', () => {
    expect(estimateEta('pickup', 20, 7000, 30)).toEqual({ etaMin: 20, etaMax: 30 });
    expect(estimateEta('pickup', 3, 0)).toEqual({ etaMin: 5, etaMax: 15 });
  });
});

const card = (
  name: string,
  o: { open?: boolean; eta?: number; distance?: number; fee?: number; nextOpen?: string } = {},
) =>
  ({
    restaurant: { name },
    distanceM: o.distance ?? 1000,
    etaMin: o.eta ?? 30,
    zone: o.fee === undefined ? null : { deliveryFeeOre: o.fee },
    service: {
      acceptingOrders: o.open ?? true,
      nextOpenAt: o.nextOpen ? new Date(o.nextOpen) : null,
    },
  }) as unknown as DiscoveryCard;
const order = (sort: Parameters<typeof compareCards>[0], cards: DiscoveryCard[]) =>
  [...cards].sort(compareCards(sort)).map((c) => c.restaurant.name);

describe('ranking', () => {
  it('open before closed for every sort; closed by soonest opening, unknown last', () => {
    const cards = [
      card('closed-never', { open: false, eta: 5 }),
      card('closed-later', { open: false, nextOpen: '2026-12-07T10:00:00Z', eta: 5 }),
      card('closed-soon', { open: false, nextOpen: '2026-12-06T17:00:00Z', eta: 5 }),
      card('open-slow', { eta: 60, distance: 100 }),
      card('open-fast', { eta: 20, distance: 900 }),
    ];
    expect(order('recommended', cards)).toEqual([
      'open-fast',
      'open-slow',
      'closed-soon',
      'closed-later',
      'closed-never',
    ]);
    expect(order('distance', cards).slice(0, 2)).toEqual(['open-slow', 'open-fast']);
  });

  it('recommended/eta tie-break on distance, then name (Danish order)', () => {
    expect(
      order('eta', [card('b', { distance: 500 }), card('a', { distance: 900 }), card('c')]),
    ).toEqual(['b', 'a', 'c']);
    expect(
      order('recommended', [card('Ærø Pizza'), card('Østerbro Grill'), card('Zorba')]),
    ).toEqual(['Zorba', 'Ærø Pizza', 'Østerbro Grill']);
  });

  it('delivery_fee: cheapest first, then ETA', () => {
    expect(
      order('delivery_fee', [
        card('49', { fee: 4900 }),
        card('free-slow', { fee: 0, eta: 50 }),
        card('free-fast', { fee: 0, eta: 25 }),
      ]),
    ).toEqual(['free-fast', 'free-slow', '49']);
  });
});

describe('discovery query validation', () => {
  const p = { lat: '55.68', lng: '12.57' };
  it('defaults and coercion', () => {
    expect(discoveryQuery.parse(p)).toEqual({
      lat: 55.68,
      lng: 12.57,
      mode: 'delivery',
      openNow: false,
      freeDelivery: false,
      sort: 'recommended',
    });
    const full = discoveryQuery.parse({
      ...p,
      cuisine: 'Pizza, sushi,',
      openNow: 'true',
      maxMinOrder: '15000',
      q: '  butter   chicken ',
      cursor: encodeCursor(40),
    });
    expect(full).toMatchObject({
      cuisine: ['pizza', 'sushi'],
      openNow: true,
      maxMinOrder: 15000,
      q: 'butter chicken',
      cursor: 40,
    });
  });

  it('refuses points outside Denmark, bad cursors, bad sorts and pickup with delivery filters', () => {
    expect(discoveryQuery.safeParse({ lat: '59.9', lng: '10.7' }).success).toBe(false); // Oslo
    expect(discoveryQuery.safeParse({ ...p, cursor: 'nope' }).success).toBe(false);
    expect(
      discoveryQuery.safeParse({ ...p, cursor: Buffer.from('{"o":-1}').toString('base64url') })
        .success,
    ).toBe(false);
    expect(discoveryQuery.safeParse({ ...p, sort: 'rating' }).success).toBe(false);
    expect(discoveryQuery.safeParse({ ...p, mode: 'pickup', maxMinOrder: '100' }).success).toBe(
      false,
    );
    expect(discoveryQuery.safeParse({ ...p, openNow: 'maybe' }).success).toBe(false);
  });

  it('search q is 2–60 characters after trimming', () => {
    expect(searchQuery.safeParse({ ...p, q: ' a ' }).success).toBe(false);
    expect(searchQuery.safeParse({ ...p, q: 'x'.repeat(61) }).success).toBe(false);
    expect(searchQuery.parse({ ...p, q: 'smørrebrød' }).q).toBe('smørrebrød');
  });

  it('restaurant page: lat and lng together or not at all', () => {
    expect(restaurantDetailQuery.safeParse({}).success).toBe(true);
    expect(restaurantDetailQuery.safeParse(p).success).toBe(true);
    expect(restaurantDetailQuery.safeParse({ lat: '55.6' }).success).toBe(false);
  });
});

describe('discovery logging', () => {
  it('never logs positions or search terms; other public URLs keep their query', () => {
    expect(redactUrl('/api/v1/restaurants?lat=55.6&lng=12.5&q=pizza')).toBe(
      '/api/v1/restaurants?[redacted]',
    );
    expect(redactUrl('/api/v1/search?q=pizza&lat=55.6&lng=12.5')).toBe('/api/v1/search?[redacted]');
    expect(redactUrl('/api/v1/restaurants/demo-pizzeria?lat=55.6&lng=12.5')).toBe(
      '/api/v1/restaurants/demo-pizzeria?[redacted]',
    );
    expect(redactUrl('/api/v1/restaurants/demo-pizzeria/menu?lang=en')).toBe(
      '/api/v1/restaurants/demo-pizzeria/menu?lang=en',
    );
  });
});

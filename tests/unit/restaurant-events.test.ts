import { describe, expect, it, vi } from 'vitest';
import { handleRestaurantEvent } from '../../src/jobs/handlers/restaurant-events.handler.js';
import type { DomainEventJob } from '../../src/jobs/queues.js';
import { distanceMeters, isInDenmark } from '../../src/utils/geo.js';

const event = (
  payload: Record<string, unknown>,
  eventType = 'restaurant.updated',
): DomainEventJob => ({
  outboxId: 1,
  aggregate: 'restaurant',
  aggregateId: 'r1',
  eventType,
  payload,
  occurredAt: new Date().toISOString(),
});
const revalidate = { url: 'https://web.test/api/revalidate', secret: 's'.repeat(32) };

describe('restaurant revalidation (F06 §7)', () => {
  it('skips when no frontend is configured', async () => {
    const fetch = vi.fn();
    await handleRestaurantEvent(event({ restaurantId: 'r1', slug: 'a' }), {
      revalidate: null,
      fetch,
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('posts tags and the old + new page paths with the shared secret', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    await handleRestaurantEvent(
      event({ restaurantId: 'r1', slug: 'pizza-roma-aarhus-c', previousSlug: 'pizza-roma' }),
      { revalidate, fetch },
    );
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe(revalidate.url);
    expect(init.headers['x-revalidate-secret']).toBe(revalidate.secret);
    expect(JSON.parse(init.body)).toEqual({
      event: 'restaurant.updated',
      tags: ['restaurant:r1', 'discovery'],
      paths: ['/r/pizza-roma-aarhus-c', '/r/pizza-roma'],
    });
  });

  it('throws on an error response so the job is retried', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 500 }));
    await expect(
      handleRestaurantEvent(event({ restaurantId: 'r1', slug: 'a', previousSlug: 'a' }), {
        revalidate,
        fetch,
      }),
    ).rejects.toThrow('HTTP 500');
    expect(JSON.parse(fetch.mock.calls[0]![1].body).paths).toEqual(['/r/a']);
  });
});

describe('geo', () => {
  it('measures distances and checks Denmark’s bounds', () => {
    // Rådhuspladsen → Kongens Nytorv ≈ 1.1 km
    const d = distanceMeters({ lat: 55.6759, lng: 12.5691 }, { lat: 55.6802, lng: 12.5858 });
    expect(d).toBeGreaterThan(1050);
    expect(d).toBeLessThan(1200);
    expect(
      distanceMeters({ lat: 55.6761, lng: 12.5683 }, { lat: 55.6771, lng: 12.5683 }),
    ).toBeCloseTo(111, 0);
    expect(isInDenmark({ lat: 55.1, lng: 14.9 })).toBe(true); // Bornholm
    expect(isInDenmark({ lat: 52.52, lng: 13.4 })).toBe(false); // Berlin
  });
});

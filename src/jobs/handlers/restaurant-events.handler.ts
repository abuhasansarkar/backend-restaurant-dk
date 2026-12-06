import { logger } from '../../config/logger.js';
import { RESTAURANT_EVENTS } from '../../services/restaurant-profile.service.js';
import { ZONE_EVENTS } from '../../services/zone.service.js';
import type { DomainEventJob } from '../queues.js';

export interface RevalidateConfig {
  url: string;
  secret: string;
}

export interface RestaurantEventDeps {
  /** null = no frontend configured (local backend-only development): events are skipped. */
  revalidate: RevalidateConfig | null;
  fetch?: typeof fetch;
}

/** Synthetic, debounced job scheduled by the menu.changed handler (F08). */
export const MENU_REVALIDATE_EVENT = 'menu.revalidate';

export const RESTAURANT_EVENT_TYPES = new Set<string>([
  ...Object.values(RESTAURANT_EVENTS),
  MENU_REVALIDATE_EVENT,
  ZONE_EVENTS.changed, // F10: delivery fees and eligibility shown on the page and in discovery
]);

/**
 * F06 §7: tell the Next.js app to revalidate the restaurant page (ISR) and its cache tags.
 * Throws on failure so BullMQ retries with backoff; revalidating twice is harmless.
 * Discovery cache busting (F11) and socket events (F14) hook in here later.
 */
export async function handleRestaurantEvent(event: DomainEventJob, deps: RestaurantEventDeps) {
  if (!deps.revalidate) return;
  const { restaurantId, slug, previousSlug } = event.payload;
  if (typeof restaurantId !== 'string' || typeof slug !== 'string') return;
  const slugs = [
    ...new Set([slug, previousSlug].filter((s): s is string => typeof s === 'string')),
  ];
  const body = {
    event: event.eventType,
    tags: [
      `restaurant:${restaurantId}`,
      ...(event.eventType === MENU_REVALIDATE_EVENT ? [`menu:${restaurantId}`] : []),
      ...(event.eventType === ZONE_EVENTS.changed ? [`zones:${restaurantId}`] : []),
      'discovery',
    ],
    paths: slugs.map((s) => `/r/${s}`),
  };
  const res = await (deps.fetch ?? fetch)(deps.revalidate.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-revalidate-secret': deps.revalidate.secret },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5_000),
  });
  if (!res.ok) throw new Error(`Revalidation failed with HTTP ${res.status}`);
  logger.debug({ restaurantId, event: event.eventType }, 'Frontend revalidated');
}

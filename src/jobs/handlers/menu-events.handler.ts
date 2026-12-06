import { MENU_EVENTS } from '../../services/menu.service.js';
import type { DomainEventJob } from '../queues.js';

export interface MenuEventDeps {
  /**
   * Debounced (F08 §7): many edits in a row cause one Next.js revalidation, 5 s after the last.
   * The public API itself is fresh immediately (cache version bump in the request).
   */
  scheduleMenuRevalidation: (restaurantId: string, slug: string) => Promise<void>;
}

export const MENU_EVENT_TYPES = new Set<string>(Object.values(MENU_EVENTS));

export async function handleMenuEvent(event: DomainEventJob, deps: MenuEventDeps) {
  const { restaurantId, slug } = event.payload;
  if (typeof restaurantId === 'string' && typeof slug === 'string') {
    await deps.scheduleMenuRevalidation(restaurantId, slug);
  }
}

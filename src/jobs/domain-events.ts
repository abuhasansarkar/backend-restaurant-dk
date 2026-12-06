import {
  AUTH_EMAIL_EVENT_TYPES,
  handleAuthEmailEvent,
  type AuthEmailDeps,
} from './handlers/auth-emails.handler.js';
import {
  handleMerchantEvent,
  MERCHANT_EVENT_TYPES,
  type MerchantEventDeps,
} from './handlers/merchant-events.handler.js';
import {
  handleMediaEvent,
  MEDIA_EVENT_TYPES,
  type MediaEventDeps,
} from './handlers/media-events.handler.js';
import {
  handleMenuEvent,
  MENU_EVENT_TYPES,
  type MenuEventDeps,
} from './handlers/menu-events.handler.js';
import {
  handleRestaurantEvent,
  RESTAURANT_EVENT_TYPES,
  type RestaurantEventDeps,
} from './handlers/restaurant-events.handler.js';
import type { DomainEventJob } from './queues.js';

export type DomainEventDeps = AuthEmailDeps &
  MerchantEventDeps &
  RestaurantEventDeps &
  MediaEventDeps &
  MenuEventDeps;

/** Routes each domain event to its handlers. Handlers must be idempotent (at-least-once delivery). */
export async function handleDomainEvent(
  event: DomainEventJob,
  deps: DomainEventDeps,
): Promise<void> {
  if (AUTH_EMAIL_EVENT_TYPES.has(event.eventType)) {
    await handleAuthEmailEvent(event, deps);
  } else if (MERCHANT_EVENT_TYPES.has(event.eventType)) {
    await handleMerchantEvent(event, deps);
  } else if (RESTAURANT_EVENT_TYPES.has(event.eventType)) {
    await handleRestaurantEvent(event, deps);
  } else if (MEDIA_EVENT_TYPES.has(event.eventType)) {
    await handleMediaEvent(event, deps);
  } else if (MENU_EVENT_TYPES.has(event.eventType)) {
    await handleMenuEvent(event, deps);
  }
}

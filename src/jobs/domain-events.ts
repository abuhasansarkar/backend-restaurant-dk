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
import type { DomainEventJob } from './queues.js';

export type DomainEventDeps = AuthEmailDeps & MerchantEventDeps;

/** Routes each domain event to its handlers. Handlers must be idempotent (at-least-once delivery). */
export async function handleDomainEvent(
  event: DomainEventJob,
  deps: DomainEventDeps,
): Promise<void> {
  if (AUTH_EMAIL_EVENT_TYPES.has(event.eventType)) {
    await handleAuthEmailEvent(event, deps);
  } else if (MERCHANT_EVENT_TYPES.has(event.eventType)) {
    await handleMerchantEvent(event, deps);
  }
}

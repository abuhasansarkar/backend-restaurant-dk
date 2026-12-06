import {
  AUTH_EMAIL_EVENT_TYPES,
  handleAuthEmailEvent,
  type AuthEmailDeps,
} from './handlers/auth-emails.handler.js';
import type { DomainEventJob } from './queues.js';

export type DomainEventDeps = AuthEmailDeps;

/** Routes each domain event to its handlers. Handlers must be idempotent (at-least-once delivery). */
export async function handleDomainEvent(
  event: DomainEventJob,
  deps: DomainEventDeps,
): Promise<void> {
  if (AUTH_EMAIL_EVENT_TYPES.has(event.eventType)) {
    await handleAuthEmailEvent(event, deps);
  }
}

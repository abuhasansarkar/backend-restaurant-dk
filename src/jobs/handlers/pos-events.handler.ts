import type { Db } from '../../config/db.js';
import { PAYMENT_EVENTS } from '../../config/payments.js';
import { autoMatchRestaurant } from '../../services/terminal.service.js';
import type { DomainEventJob } from '../queues.js';

/**
 * F24: a payment recorded as (partly) paid by terminal may already have its terminal transaction
 * (webhooks are fast): try to match the restaurant's open transactions right away.
 */
export async function handlePosEvent(event: DomainEventJob, deps: { db: Db }) {
  if (event.eventType !== PAYMENT_EVENTS.paid) return;
  const { restaurantId, method } = event.payload as { restaurantId?: unknown; method?: unknown };
  if (typeof restaurantId !== 'string' || (method !== 'terminal' && method !== 'mixed')) return;
  await autoMatchRestaurant(deps.db, restaurantId);
}

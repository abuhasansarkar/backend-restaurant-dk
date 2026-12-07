import type { OutboxRow } from '../models/platform.js';

const iso = (d: Date | null) => (d ? d.toISOString() : null);

/** An outbox event for operators (F30 A). The payload carries ids and sometimes a reason. */
export function outboxEventView(e: OutboxRow) {
  return {
    id: e.id,
    aggregate: e.aggregate,
    aggregateId: e.aggregateId,
    eventType: e.eventType,
    status: e.status,
    attempts: e.attempts,
    lastError: e.lastError,
    payload: e.payload,
    createdAt: e.createdAt.toISOString(),
    nextAttemptAt: e.nextAttemptAt.toISOString(),
    lastFailedAt: iso(e.lastFailedAt),
    publishedAt: iso(e.publishedAt),
    deadAt: iso(e.deadAt),
  };
}

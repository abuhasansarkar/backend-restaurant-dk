import { and, asc, eq, isNull, lt } from 'drizzle-orm';
import type { Db } from '../config/db.js';
import { outbox, type OutboxRow } from '../models/platform.js';

/** After this many failed publish attempts an event stays unpublished and must be investigated (alert). */
export const OUTBOX_MAX_ATTEMPTS = 10;

export type PublishFn = (event: OutboxRow) => Promise<void>;

/**
 * Publishes one batch of unpublished outbox events in id order.
 * - `FOR UPDATE SKIP LOCKED` lets several workers run safely in parallel.
 * - Stops at the first failure so events for the same aggregate are never published out of order.
 * - Consumers must be idempotent (keyed by outbox id): publishing is at-least-once.
 * Returns the number of events published.
 */
export async function relayOutboxBatch(db: Db, publish: PublishFn, limit = 100): Promise<number> {
  return db.transaction(async (tx) => {
    const rows = await tx
      .select()
      .from(outbox)
      .where(and(isNull(outbox.publishedAt), lt(outbox.attempts, OUTBOX_MAX_ATTEMPTS)))
      .orderBy(asc(outbox.id))
      .limit(limit)
      .for('update', { skipLocked: true });

    let published = 0;
    for (const row of rows) {
      try {
        await publish(row);
        await tx
          .update(outbox)
          .set({ publishedAt: new Date(), attempts: row.attempts + 1, lastError: null })
          .where(eq(outbox.id, row.id));
        published++;
      } catch (err) {
        await tx
          .update(outbox)
          .set({ attempts: row.attempts + 1, lastError: String(err).slice(0, 1000) })
          .where(eq(outbox.id, row.id));
        break;
      }
    }
    return published;
  });
}

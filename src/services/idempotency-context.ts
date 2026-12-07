import { AsyncLocalStorage } from 'node:async_hooks';
import { and, eq, isNull } from 'drizzle-orm';
import type { Db } from '../config/db.js';
import { idempotencyKeys } from '../models/platform.js';

/*
 * F30 B: while an idempotent request runs, this names its idempotency record. Every business
 * change writes an outbox event in its own transaction, and `enqueueEvent` stamps the record as
 * committed in that same transaction: after a crash between the commit and storing the response,
 * the retry knows the work is done and rebuilds the answer instead of running it again.
 */
const storage = new AsyncLocalStorage<{ recordId: number }>();

export function runWithIdempotencyRecord<T>(recordId: number, fn: () => Promise<T>): Promise<T> {
  return storage.run({ recordId }, fn);
}

/** In the business transaction: marks the running request's record (no-op outside one). */
export async function markIdempotencyCommitted(tx: Pick<Db, 'update'>, ref: string): Promise<void> {
  const current = storage.getStore();
  if (!current) return;
  await tx
    .update(idempotencyKeys)
    .set({ committedAt: new Date(), committedRef: ref })
    .where(and(eq(idempotencyKeys.id, current.recordId), isNull(idempotencyKeys.committedAt)));
}

import { and, eq, isNull, lte } from 'drizzle-orm';
import type { Db } from '../config/db.js';
import { IDEMPOTENCY_LEASE_SECONDS, IDEMPOTENCY_TTL_HOURS } from '../config/checkout.js';
import { idempotencyKeys } from '../models/platform.js';
import { AppError } from '../utils/errors.js';
import { runWithIdempotencyRecord } from './idempotency-context.js';

export const IdempotencyErrors = {
  reused: () =>
    new AppError(
      'IDEMPOTENCY_KEY_REUSED',
      422,
      'This Idempotency-Key was already used for a different request',
    ),
  inProgress: () =>
    new AppError(
      'IDEMPOTENCY_IN_PROGRESS',
      409,
      'The same request is still being processed; retry in a moment',
    ),
};

export interface StoredResponse {
  status: number;
  body: unknown;
  replayed: boolean;
}

/** What the business transaction left on the record (F30 B). */
export interface CommittedRecord {
  createdAt: Date;
  committedAt: Date | null;
  committedRef: string | null;
}

export interface IdempotencyOptions {
  /**
   * Rebuilds the response from business data when the work was committed but the response was
   * never stored (a crash in between). Null: nothing was done after all.
   */
  recover?: (record: CommittedRecord) => Promise<{ status: number; body: unknown } | null>;
  /** Errors meaning "this key's work already exists" (e.g. a business unique key): try `recover`. */
  recoverOn?: (err: unknown) => boolean;
}

/** Test-only fault points (F30 B crash tests). */
export interface IdempotencyFaults {
  /** Called after the work committed, before its response is stored: throw to simulate a crash. */
  afterCommit?: (route: string) => void;
}

/**
 * Runs `fn` at most once per (scope, key) (system-architecture §3). A repeat with the same
 * request returns the stored response; with a different one, 422; while the first one runs,
 * 409. Failures are not stored, so the client can fix the request and retry with the same key.
 *
 * F30 B: the business transaction stamps the record (`committed_at`, via the outbox write). A
 * record committed but never completed (the process died in between) is recovered: `recover`
 * rebuilds the response from business data and the retry gets it as a replay. A record that was
 * never committed is taken over after its lease.
 */
export function createIdempotencyService({ db, faults }: { db: Db; faults?: IdempotencyFaults }) {
  async function claim(scope: string, key: string, route: string, requestHash: string, now: Date) {
    const [row] = await db
      .insert(idempotencyKeys)
      .values({
        scope,
        key,
        route,
        requestHash,
        expiresAt: new Date(now.getTime() + IDEMPOTENCY_TTL_HOURS * 3600_000),
      })
      .onConflictDoNothing()
      .returning({ id: idempotencyKeys.id });
    return row?.id ?? null;
  }

  async function complete(id: number, result: { status: number; body: unknown }) {
    await db
      .update(idempotencyKeys)
      .set({ status: 'completed', responseStatus: result.status, responseBody: result.body })
      .where(eq(idempotencyKeys.id, id));
  }

  return {
    async run(
      input: { scope: string; key: string; route: string; requestHash: string },
      fn: () => Promise<{ status: number; body: unknown }>,
      options: IdempotencyOptions = {},
      now = new Date(),
    ): Promise<StoredResponse> {
      const { scope, key, route, requestHash } = input;
      let id = await claim(scope, key, route, requestHash, now);
      if (id === null) {
        const [existing] = await db
          .select()
          .from(idempotencyKeys)
          .where(and(eq(idempotencyKeys.scope, scope), eq(idempotencyKeys.key, key)))
          .limit(1);
        if (existing) {
          const stale =
            existing.status === 'in_progress' &&
            existing.committedAt === null &&
            existing.createdAt.getTime() < now.getTime() - IDEMPOTENCY_LEASE_SECONDS * 1000;
          if (existing.expiresAt <= now || stale) {
            // Expired, or abandoned before its work committed: start over.
            await db.delete(idempotencyKeys).where(eq(idempotencyKeys.id, existing.id));
          } else if (existing.route !== route || existing.requestHash !== requestHash) {
            throw IdempotencyErrors.reused();
          } else if (existing.status === 'completed') {
            return {
              status: existing.responseStatus ?? 200,
              body: existing.responseBody,
              replayed: true,
            };
          } else if (existing.committedAt !== null && options.recover) {
            // The work is done; its response was lost (or is being stored right now).
            const rebuilt = await options.recover(existing);
            if (rebuilt) {
              await complete(existing.id, rebuilt);
              return { ...rebuilt, replayed: true };
            }
            throw IdempotencyErrors.inProgress();
          } else {
            throw IdempotencyErrors.inProgress();
          }
        }
        id = await claim(scope, key, route, requestHash, now);
        if (id === null) throw IdempotencyErrors.inProgress();
      }

      const recordId = id;
      let result: { status: number; body: unknown };
      try {
        result = await runWithIdempotencyRecord(recordId, fn);
      } catch (err) {
        // The key's work exists already (e.g. after an expired record): answer with it.
        if (options.recover && options.recoverOn?.(err)) {
          const rebuilt = await options.recover({
            createdAt: now,
            committedAt: null,
            committedRef: null,
          });
          if (rebuilt) {
            await complete(recordId, rebuilt);
            return { ...rebuilt, replayed: true };
          }
        }
        // Only forget a record whose work did not commit: otherwise a retry would run it twice.
        await db
          .delete(idempotencyKeys)
          .where(and(eq(idempotencyKeys.id, recordId), isNull(idempotencyKeys.committedAt)));
        throw err;
      }
      faults?.afterCommit?.(route);
      await complete(recordId, result);
      return { ...result, replayed: false };
    },
  };
}

export type IdempotencyService = ReturnType<typeof createIdempotencyService>;

/** Deletes expired keys (worker, hourly). */
export async function cleanupIdempotencyKeys(db: Db, now = new Date()): Promise<number> {
  const rows = await db
    .delete(idempotencyKeys)
    .where(lte(idempotencyKeys.expiresAt, now))
    .returning({ id: idempotencyKeys.id });
  return rows.length;
}

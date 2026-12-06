import { and, eq, lte } from 'drizzle-orm';
import type { Db } from '../config/db.js';
import { IDEMPOTENCY_STALE_SECONDS, IDEMPOTENCY_TTL_HOURS } from '../config/checkout.js';
import { idempotencyKeys } from '../models/platform.js';
import { AppError } from '../utils/errors.js';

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

/**
 * Runs `fn` at most once per (scope, key) (system-architecture §3). A repeat with the same
 * request returns the stored response; with a different one, 422; while the first one runs,
 * 409. Failures are not stored, so the client can fix the request and retry with the same key.
 */
export function createIdempotencyService({ db }: { db: Db }) {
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

  return {
    async run(
      input: { scope: string; key: string; route: string; requestHash: string },
      fn: () => Promise<{ status: number; body: unknown }>,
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
            existing.createdAt.getTime() < now.getTime() - IDEMPOTENCY_STALE_SECONDS * 1000;
          if (existing.expiresAt <= now || stale) {
            // Expired, or abandoned by a crashed request: start over.
            await db.delete(idempotencyKeys).where(eq(idempotencyKeys.id, existing.id));
          } else if (existing.route !== route || existing.requestHash !== requestHash) {
            throw IdempotencyErrors.reused();
          } else if (existing.status === 'completed') {
            return {
              status: existing.responseStatus ?? 200,
              body: existing.responseBody,
              replayed: true,
            };
          } else {
            throw IdempotencyErrors.inProgress();
          }
        }
        id = await claim(scope, key, route, requestHash, now);
        if (id === null) throw IdempotencyErrors.inProgress();
      }

      let result: { status: number; body: unknown };
      try {
        result = await fn();
      } catch (err) {
        await db.delete(idempotencyKeys).where(eq(idempotencyKeys.id, id));
        throw err;
      }
      await db
        .update(idempotencyKeys)
        .set({ status: 'completed', responseStatus: result.status, responseBody: result.body })
        .where(eq(idempotencyKeys.id, id));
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

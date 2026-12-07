import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Db } from '../config/db.js';
import { logger } from '../config/logger.js';
import { outbox, type OutboxRow } from '../models/platform.js';

/** After this many failed publish attempts an event is `dead`: an alert fires, an operator replays it. */
export const OUTBOX_MAX_ATTEMPTS = 10;
/** A relay owns its claimed events this long; a relay that dies loses them to the next one. */
export const OUTBOX_CLAIM_SECONDS = 30;
/** One publish may take this long (BullMQ/Redis); then it counts as failed. */
export const OUTBOX_PUBLISH_TIMEOUT_MS = 5_000;
/** Backoff cap between attempts. */
export const OUTBOX_MAX_BACKOFF_MS = 15 * 60_000;
/** After this many failures in one batch the queue is down: the rest is released, not attempted. */
export const OUTBOX_BATCH_FAILURE_LIMIT = 3;

/** The publisher; `signal` aborts when the publish timeout is reached. */
export type PublishFn = (event: OutboxRow, signal: AbortSignal) => Promise<void>;

export interface RelayOptions {
  limit?: number;
  timeoutMs?: number;
  /** Clock and randomness, for tests. */
  now?: () => Date;
  random?: () => number;
}

export interface RelayResult {
  claimed: number;
  published: number;
  failed: number;
  dead: number;
}

/** 2^attempts seconds, at most 15 min, ± 20 % jitter so a recovering queue is not hit all at once. */
export function outboxBackoffMs(attempts: number, random: () => number = Math.random): number {
  const base = Math.min(2 ** attempts * 1000, OUTBOX_MAX_BACKOFF_MS);
  return Math.round(base * (0.8 + 0.4 * random()));
}

/** Rejects after `ms` and aborts the publisher's signal. */
export async function publishWithTimeout(
  publish: PublishFn,
  event: OutboxRow,
  ms: number,
): Promise<void> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`publish timed out after ${ms} ms`));
    }, ms);
  });
  try {
    await Promise.race([publish(event, controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Claims due events, publishes them outside any transaction and marks each one.
 * - Claim: one short statement. An event is due when it is pending, its backoff is over, nobody
 *   holds a live claim, and every earlier event of its aggregate is published: order is kept per
 *   aggregate, and one stuck event never blocks the others.
 * - Publish: each with a timeout. Consumers must be idempotent (keyed by outbox id): publishing is
 *   at-least-once (a relay that dies after publishing loses its claim and the event goes again).
 * - Mark: published, or failed with a backoff; the last attempt makes it `dead` (alert).
 */
export async function relayOutboxBatch(
  db: Db,
  publish: PublishFn,
  options: RelayOptions = {},
): Promise<RelayResult> {
  const limit = options.limit ?? 100;
  const timeoutMs = options.timeoutMs ?? OUTBOX_PUBLISH_TIMEOUT_MS;
  const clock = options.now ?? (() => new Date());
  const random = options.random ?? Math.random;
  const now = clock();
  const claimUntil = new Date(now.getTime() + OUTBOX_CLAIM_SECONDS * 1000);
  const at = now.toISOString();

  const claimed = await db.execute<Record<string, unknown>>(sql`
    update outbox set claimed_until = ${claimUntil.toISOString()}::timestamptz
    where id in (
      select o.id from outbox o
      where o.status = 'pending'
        and o.next_attempt_at <= ${at}::timestamptz
        and (o.claimed_until is null or o.claimed_until < ${at}::timestamptz)
        and not exists (
          select 1 from outbox e
          where e.aggregate = o.aggregate and e.aggregate_id = o.aggregate_id
            and e.status <> 'published' and e.id < o.id)
      order by o.id
      limit ${limit}
      for update skip locked)
    returning id`);
  const ids = claimed.rows.map((r) => Number(r.id));
  const result: RelayResult = { claimed: ids.length, published: 0, failed: 0, dead: 0 };
  if (ids.length === 0) return result;
  const rows = await db.select().from(outbox).where(inArray(outbox.id, ids)).orderBy(outbox.id);

  const deadline = now.getTime() + (OUTBOX_CLAIM_SECONDS * 1000) / 2;
  const mine = (id: number) => and(eq(outbox.id, id), eq(outbox.claimedUntil, claimUntil));
  let index = 0;
  for (; index < rows.length; index++) {
    const row = rows[index]!;
    // Queue down, or half the claim used up: leave the rest for the next round.
    if (result.failed >= OUTBOX_BATCH_FAILURE_LIMIT || clock().getTime() > deadline) break;
    try {
      await publishWithTimeout(publish, row, timeoutMs);
      await db
        .update(outbox)
        .set({
          status: 'published',
          publishedAt: clock(),
          attempts: row.attempts + 1,
          lastError: null,
          claimedUntil: null,
        })
        .where(mine(row.id));
      result.published++;
    } catch (err) {
      const attempts = row.attempts + 1;
      const failedAt = clock();
      const dead = attempts >= OUTBOX_MAX_ATTEMPTS;
      await db
        .update(outbox)
        .set({
          attempts,
          lastError: String(err).slice(0, 1000),
          lastFailedAt: failedAt,
          claimedUntil: null,
          nextAttemptAt: new Date(failedAt.getTime() + outboxBackoffMs(attempts, random)),
          ...(dead ? { status: 'dead' as const, deadAt: failedAt } : {}),
        })
        .where(mine(row.id));
      result.failed++;
      if (dead) {
        result.dead++;
        // Its aggregate waits behind it (later events would be out of order): page someone.
        logger.error(
          {
            alert: 'outbox_dead',
            outboxId: row.id,
            aggregate: row.aggregate,
            eventType: row.eventType,
            attempts,
          },
          'Outbox event is dead; replay it from the admin API after fixing the cause',
        );
      }
    }
  }
  const rest = rows.slice(index).map((r) => r.id);
  if (rest.length > 0) {
    await db
      .update(outbox)
      .set({ claimedUntil: null })
      .where(and(inArray(outbox.id, rest), eq(outbox.claimedUntil, claimUntil)));
  }
  return result;
}

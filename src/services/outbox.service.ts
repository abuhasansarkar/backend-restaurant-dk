import { and, desc, eq, lt, sql } from 'drizzle-orm';
import type { Db } from '../config/db.js';
import { outbox, type OutboxStatus } from '../models/platform.js';
import { AppError, Errors } from '../utils/errors.js';
import { recordAudit, type AuditContext } from './audit.service.js';
import { markIdempotencyCommitted } from './idempotency-context.js';

/** Either the db or an open transaction: events must be written in the business transaction. */
type DbOrTx = Pick<Db, 'insert' | 'update'>;

export interface DomainEvent {
  aggregate: string;
  aggregateId: string;
  eventType: string;
  payload: Record<string, unknown>;
}

export async function enqueueEvent(tx: DbOrTx, event: DomainEvent): Promise<void> {
  await tx.insert(outbox).values(event);
  // F30 B: inside an idempotent request, the business change is now committed with this event.
  await markIdempotencyCommitted(tx, `${event.aggregate}:${event.aggregateId}`);
}

// ---------- F30 A: health and operator replay ----------

export interface OutboxMetrics {
  /** Seconds since the oldest pending event was written (0 when none). */
  oldestPendingAgeS: number;
  deadCount: number;
  /** Events whose last publish failed in the past minute. */
  publishFailures1m: number;
}

export async function outboxMetrics(db: Db, now = new Date()): Promise<OutboxMetrics> {
  const at = now.toISOString();
  const [row] = (
    await db.execute<{ oldest: string | null; dead: number; failures: number }>(sql`
      select
        (select extract(epoch from ${at}::timestamptz - min(created_at))
           from outbox where status = 'pending') as oldest,
        (select count(*)::int from outbox where status = 'dead') as dead,
        (select count(*)::int from outbox
           where last_failed_at > ${at}::timestamptz - interval '1 minute') as failures`)
  ).rows;
  return {
    oldestPendingAgeS: Math.max(0, Math.floor(Number(row?.oldest ?? 0))),
    deadCount: Number(row?.dead ?? 0),
    publishFailures1m: Number(row?.failures ?? 0),
  };
}

/** Alert thresholds (F14 checklist): pending older than a minute, or any dead event. */
export const OUTBOX_ALERT = { oldestPendingS: 60, dead: 0 } as const;

export function outboxAlerts(m: OutboxMetrics): string[] {
  const alerts: string[] = [];
  if (m.oldestPendingAgeS > OUTBOX_ALERT.oldestPendingS) alerts.push('outbox_backlog');
  if (m.deadCount > OUTBOX_ALERT.dead) alerts.push('outbox_dead');
  return alerts;
}

export const OutboxErrors = {
  notDead: (status: string) =>
    new AppError('OUTBOX_NOT_DEAD', 409, 'Only a dead event can be replayed', { status }),
};

export function createOutboxAdminService({ db }: { db: Db }) {
  return {
    /** Newest first; `before` = the last id of the previous page. */
    async list(query: { status: OutboxStatus; before?: number; limit: number }) {
      const rows = await db
        .select()
        .from(outbox)
        .where(
          and(
            eq(outbox.status, query.status),
            query.before === undefined ? undefined : lt(outbox.id, query.before),
          ),
        )
        .orderBy(desc(outbox.id))
        .limit(query.limit + 1);
      const more = rows.length > query.limit;
      const items = rows.slice(0, query.limit);
      return { items, nextBefore: more ? items[items.length - 1]!.id : null };
    },

    /** A dead event goes back to pending with a fresh attempt count (audited, with a reason). */
    async replay(id: number, reason: string, ctx: AuditContext, now = new Date()) {
      return db.transaction(async (tx) => {
        const [row] = await tx.select().from(outbox).where(eq(outbox.id, id)).for('update');
        if (!row) throw Errors.notFound('Outbox event');
        if (row.status !== 'dead') throw OutboxErrors.notDead(row.status);
        const [updated] = await tx
          .update(outbox)
          .set({
            status: 'pending',
            attempts: 0,
            nextAttemptAt: now,
            claimedUntil: null,
            deadAt: null,
          })
          .where(eq(outbox.id, id))
          .returning();
        await recordAudit(tx, ctx, {
          action: 'outbox.replayed',
          entity: 'outbox',
          entityId: String(id),
          before: { status: 'dead', attempts: row.attempts, lastError: row.lastError },
          after: { status: 'pending', attempts: 0 },
          reason,
          metadata: { aggregate: row.aggregate, eventType: row.eventType },
        });
        return updated!;
      });
    },
  };
}

export type OutboxAdminService = ReturnType<typeof createOutboxAdminService>;

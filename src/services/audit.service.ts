import { and, desc, eq, gte, lt, or, sql, type SQL } from 'drizzle-orm';
import type { Request } from 'express';
import { AUDIT_REDACT_KEY, REDACTED } from '../config/audit.js';
import type { Db } from '../config/db.js';
import { auditLogs, type AuditLog } from '../models/audit.js';
import { users } from '../models/users.js';
import { decodeCursor, encodeCursor } from '../utils/cursor.js';
import type { DbOrTx } from '../repositories/users.repository.js';

/** Who did it and from where. Built once per request with `auditContextFromRequest`. */
export interface AuditContext {
  actorUserId?: string | null;
  actorRole: string;
  ip?: string | null;
  userAgent?: string | null;
  requestId?: string | null;
  /** The admin's support session (F21): added to every entry's metadata. */
  supportSessionId?: string | null;
}

export interface AuditEntry {
  action: string;
  entity: string;
  entityId?: string | null;
  merchantId?: string | null;
  restaurantId?: string | null;
  /** Full or partial objects; only the fields that differ are stored. */
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
  reason?: string | null;
  metadata?: Record<string, unknown> | null;
}

export const SYSTEM_ACTOR: AuditContext = { actorRole: 'system' };

/** Recursively replaces sensitive keys and turns Dates into ISO strings. */
export function redact(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [
        k,
        AUDIT_REDACT_KEY.test(k) ? REDACTED : redact(v),
      ]),
    );
  }
  return value;
}

/** Keeps only the keys whose values differ (compared after redaction/serialisation). */
export function diff(
  before: Record<string, unknown> | null | undefined,
  after: Record<string, unknown> | null | undefined,
): { before: Record<string, unknown> | null; after: Record<string, unknown> | null } {
  const b = (before ? redact(before) : null) as Record<string, unknown> | null;
  const a = (after ? redact(after) : null) as Record<string, unknown> | null;
  if (!b || !a) return { before: b, after: a };
  const changedBefore: Record<string, unknown> = {};
  const changedAfter: Record<string, unknown> = {};
  for (const key of new Set([...Object.keys(b), ...Object.keys(a)])) {
    if (JSON.stringify(b[key]) !== JSON.stringify(a[key])) {
      changedBefore[key] = b[key] ?? null;
      changedAfter[key] = a[key] ?? null;
    }
  }
  return { before: changedBefore, after: changedAfter };
}

/**
 * Writes one audit entry. Pass the business transaction, so the entry commits or rolls back
 * together with the change it describes (F04 §7).
 */
export async function recordAudit(tx: DbOrTx, ctx: AuditContext, entry: AuditEntry): Promise<void> {
  const changes = diff(entry.before, entry.after);
  await tx.insert(auditLogs).values({
    actorUserId: ctx.actorUserId ?? null,
    actorRole: ctx.actorRole,
    action: entry.action,
    entity: entry.entity,
    entityId: entry.entityId ?? null,
    merchantId: entry.merchantId ?? null,
    restaurantId: entry.restaurantId ?? null,
    before: changes.before,
    after: changes.after,
    reason: entry.reason ?? null,
    metadata:
      entry.metadata || ctx.supportSessionId
        ? (redact({
            ...entry.metadata,
            ...(ctx.supportSessionId ? { supportSessionId: ctx.supportSessionId } : {}),
          }) as Record<string, unknown>)
        : null,
    ip: ctx.ip ?? null,
    userAgent: ctx.userAgent?.slice(0, 300) ?? null,
    requestId: ctx.requestId ?? null,
  });
}

/** Describes the current actor for the audit log. */
export function actorRoleFromRequest(req: Request): string {
  const auth = req.auth;
  if (!auth) return 'anonymous';
  if (auth.adminRole && auth.mfa) return `admin:${auth.adminRole}`;
  const tenant = req.tenant;
  if (tenant) {
    if (tenant.isOwner) return 'owner';
    const roles = 'roles' in tenant ? tenant.roles : [];
    return roles.length ? [...roles].sort().join('+') : 'staff';
  }
  return 'user';
}

export function auditContextFromRequest(req: Request): AuditContext {
  return {
    actorUserId: req.auth?.userId ?? null,
    actorRole: actorRoleFromRequest(req),
    ip: req.ip ?? null,
    userAgent: req.get('user-agent') ?? null,
    requestId: req.requestId,
    ...(req.tenant?.supportSessionId ? { supportSessionId: req.tenant.supportSessionId } : {}),
  };
}

// ---------- reading ----------

export interface AuditQuery {
  from: Date;
  to: Date;
  entity?: string;
  entityId?: string;
  action?: string;
  actorUserId?: string;
  /** Merchant views: an actor filter never matches platform staff (their ids stay hidden). */
  staffActorsOnly?: boolean;
  merchantId?: string;
  restaurantId?: string;
  cursor?: { createdAt: Date; id: string };
  limit: number;
}

export type AuditRow = AuditLog & { actorName: string | null };

export const encodeAuditCursor = encodeCursor;
export const decodeAuditCursor = decodeCursor;

/** Newest first, keyset-paginated. Always bounded by a date range (partition pruning). */
export async function queryAuditLogs(db: Db, q: AuditQuery) {
  const conditions: SQL[] = [gte(auditLogs.createdAt, q.from), lt(auditLogs.createdAt, q.to)];
  if (q.entity) conditions.push(eq(auditLogs.entity, q.entity));
  if (q.entityId) conditions.push(eq(auditLogs.entityId, q.entityId));
  if (q.action) conditions.push(eq(auditLogs.action, q.action));
  if (q.actorUserId) conditions.push(eq(auditLogs.actorUserId, q.actorUserId));
  if (q.staffActorsOnly) conditions.push(sql`${auditLogs.actorRole} not like 'admin:%'`);
  if (q.merchantId) conditions.push(eq(auditLogs.merchantId, q.merchantId));
  if (q.restaurantId) conditions.push(eq(auditLogs.restaurantId, q.restaurantId));
  if (q.cursor) {
    conditions.push(
      or(
        lt(auditLogs.createdAt, q.cursor.createdAt),
        and(eq(auditLogs.createdAt, q.cursor.createdAt), lt(auditLogs.id, q.cursor.id)),
      )!,
    );
  }

  const rows = await db
    .select({
      log: auditLogs,
      actorName: sql<
        string | null
      >`nullif(trim(concat_ws(' ', ${users.firstName}, ${users.lastName})), '')`,
    })
    .from(auditLogs)
    .leftJoin(users, eq(users.id, auditLogs.actorUserId))
    .where(and(...conditions))
    .orderBy(desc(auditLogs.createdAt), desc(auditLogs.id))
    .limit(q.limit + 1);

  const page = rows.slice(0, q.limit).map((r): AuditRow => ({ ...r.log, actorName: r.actorName }));
  const last = page.at(-1);
  return {
    items: page,
    nextCursor: rows.length > q.limit && last ? encodeAuditCursor(last) : null,
  };
}

export interface AuditMaintenanceResult {
  /** Monthly partitions dropped by retention. */
  dropped: number;
  /** Rows moved out of the default partition into monthly ones (F30 C). */
  moved: number;
  /** Rows in the default partition that were past retention (removed with it). */
  expired: number;
  /** Rows still in the default partition afterwards: should always be 0 (alert otherwise). */
  remaining: number;
}

/**
 * Partition maintenance and retention (run by the worker): upcoming monthly partitions, rows that
 * landed in the default partition moved to their months (F30 C), then expired months dropped.
 */
export async function maintainAuditPartitions(
  db: Db,
  monthsAhead: number,
  retention: string,
): Promise<AuditMaintenanceResult> {
  await db.execute(sql`select audit_logs_ensure_partitions(${monthsAhead})`);
  const rehomed = await db.execute<{ moved: number; expired: number; remaining: number }>(
    sql`select * from audit_logs_rehome_default(${retention}::interval)`,
  );
  const result = await db.execute<{ dropped: number }>(
    sql`select audit_logs_drop_expired(${retention}::interval) as dropped`,
  );
  const r = rehomed.rows[0];
  return {
    dropped: Number(result.rows[0]?.dropped ?? 0),
    moved: Number(r?.moved ?? 0),
    expired: Number(r?.expired ?? 0),
    remaining: Number(r?.remaining ?? 0),
  };
}

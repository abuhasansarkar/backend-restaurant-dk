import { sql } from 'drizzle-orm';
import { index, jsonb, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { v7 as uuidv7 } from 'uuid';

/**
 * Append-only audit trail (F04). Partitioned by month on `created_at` (see migration 0003), so the
 * primary key includes `created_at`. No foreign keys: entries must outlive the rows they describe.
 * UPDATE/DELETE/TRUNCATE are blocked by triggers; retention drops whole monthly partitions.
 */
export const auditLogs = pgTable(
  'audit_logs',
  {
    id: uuid('id')
      .notNull()
      .$defaultFn(() => uuidv7()),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    /** Null for system jobs and anonymous attempts. */
    actorUserId: uuid('actor_user_id'),
    /** e.g. owner, manager, cashier+kitchen, admin:support, customer, system */
    actorRole: text('actor_role').notNull(),
    action: text('action').notNull(),
    entity: text('entity').notNull(),
    entityId: text('entity_id'),
    merchantId: uuid('merchant_id'),
    restaurantId: uuid('restaurant_id'),
    /** Only the changed fields, sensitive keys redacted. */
    before: jsonb('before').$type<Record<string, unknown>>(),
    after: jsonb('after').$type<Record<string, unknown>>(),
    reason: text('reason'),
    metadata: jsonb('metadata').$type<Record<string, unknown>>(),
    ip: text('ip'),
    userAgent: text('user_agent'),
    requestId: text('request_id'),
  },
  (t) => [
    primaryKey({ columns: [t.id, t.createdAt] }),
    index('audit_logs_entity_idx').on(t.entity, t.entityId, sql`${t.createdAt} desc`),
    index('audit_logs_restaurant_idx').on(t.restaurantId, sql`${t.createdAt} desc`),
    index('audit_logs_merchant_idx').on(t.merchantId, sql`${t.createdAt} desc`),
    index('audit_logs_actor_idx').on(t.actorUserId, sql`${t.createdAt} desc`),
  ],
);

export type AuditLog = typeof auditLogs.$inferSelect;

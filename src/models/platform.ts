import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

export const OUTBOX_STATUSES = ['pending', 'published', 'dead'] as const;
export type OutboxStatus = (typeof OUTBOX_STATUSES)[number];

/**
 * Transactional outbox (F01, completed in F14). Domain events are inserted in the same DB transaction
 * as the business change, then published by the worker. Guarantees no lost events.
 *
 * F30 A: each event is claimed for a short lease, published outside any transaction and then
 * marked. Failures wait with a backoff; after the last attempt the event is `dead` (alert; an
 * operator replays it). Order is kept per aggregate: an event waits for the earlier ones of its
 * aggregate.
 */
export const outbox = pgTable(
  'outbox',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    aggregate: text('aggregate').notNull(),
    aggregateId: text('aggregate_id').notNull(),
    eventType: text('event_type').notNull(),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    status: text('status', { enum: OUTBOX_STATUSES }).notNull().default('pending'),
    /** Not published before this time (backoff after a failure). */
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    /** A relay works on it until then; an expired claim is taken over (the relay died). */
    claimedUntil: timestamp('claimed_until', { withTimezone: true }),
    publishedAt: timestamp('published_at', { withTimezone: true }),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    lastFailedAt: timestamp('last_failed_at', { withTimezone: true }),
    deadAt: timestamp('dead_at', { withTimezone: true }),
  },
  (t) => [
    index('outbox_due_idx')
      .on(t.status, t.nextAttemptAt, t.id)
      .where(sql`${t.status} = 'pending'`),
    // "An earlier event of the same aggregate is not published yet."
    index('outbox_open_aggregate_idx')
      .on(t.aggregate, t.aggregateId, t.id)
      .where(sql`${t.status} <> 'published'`),
    // F22 retention: published events are deleted after 30 days.
    index('outbox_published_idx')
      .on(t.publishedAt)
      .where(sql`${t.publishedAt} is not null`),
    check(
      'outbox_status_dates',
      sql`(${t.status} = 'published') = (${t.publishedAt} is not null) and (${t.status} = 'dead') = (${t.deadAt} is not null)`,
    ),
  ],
);

/**
 * Idempotency keys (used from F13 onward). `scope` is the user id or guest token hash, so keys are
 * unique per caller, never globally.
 */
export const idempotencyKeys = pgTable(
  'idempotency_keys',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    scope: text('scope').notNull(),
    key: text('key').notNull(),
    route: text('route').notNull(),
    requestHash: text('request_hash').notNull(),
    status: text('status', { enum: ['in_progress', 'completed'] })
      .notNull()
      .default('in_progress'),
    responseStatus: integer('response_status'),
    responseBody: jsonb('response_body'),
    /**
     * F30 B: set in the business transaction (by the outbox write), so a retry after a crash
     * between the commit and storing the response rebuilds it instead of running twice.
     */
    committedAt: timestamp('committed_at', { withTimezone: true }),
    /** The first event's `aggregate:aggregateId` of that transaction. */
    committedRef: text('committed_ref'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex('idempotency_keys_scope_key_uq').on(t.scope, t.key),
    index('idempotency_keys_expires_idx').on(t.expiresAt),
  ],
);

/** Platform settings editable by super admins without a deploy (F21), e.g. max restaurants per checkout. */
export const appSettings = pgTable('app_settings', {
  key: text('key').primaryKey(),
  value: jsonb('value').notNull(),
  version: integer('version').notNull().default(1),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  updatedBy: text('updated_by'),
});

/** Simple feature flags, e.g. multi-restaurant cart, city rollout. */
export const featureFlags = pgTable('feature_flags', {
  key: text('key').primaryKey(),
  enabled: boolean('enabled').notNull().default(false),
  rules: jsonb('rules').$type<Record<string, unknown>>().notNull().default({}),
  description: text('description'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export type OutboxRow = typeof outbox.$inferSelect;
export type NewOutboxRow = typeof outbox.$inferInsert;

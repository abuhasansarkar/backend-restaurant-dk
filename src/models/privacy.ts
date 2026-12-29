import {
  boolean,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { createdAt, idColumn } from './columns.js';
import { users } from './users.js';

/** Privacy & GDPR (F22). */

export const CONSENT_TYPES = ['analytics', 'marketing'] as const;
export type ConsentType = (typeof CONSENT_TYPES)[number];

/**
 * Consent history: one row per change, never updated, so it shows what was agreed to, which text
 * version and when. The current state is the newest row per type.
 */
export const consents = pgTable(
  'consents',
  {
    id: idColumn(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    type: text('type', { enum: CONSENT_TYPES }).notNull(),
    granted: boolean('granted').notNull(),
    /** The version of the consent text shown (e.g. the cookie banner's). */
    version: text('version').notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('consents_user_idx').on(t.userId, t.type, t.createdAt.desc())],
);

export const DATA_EXPORT_STATUSES = ['pending', 'ready', 'failed', 'expired'] as const;
export type DataExportStatus = (typeof DATA_EXPORT_STATUSES)[number];

/**
 * "Download my data". Made by the worker; the JSON is stored AES-256-GCM encrypted and can be
 * downloaded by its owner until `expires_at` (24 h), after which the content is dropped.
 */
export const dataExports = pgTable(
  'data_exports',
  {
    id: idColumn(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    status: text('status', { enum: DATA_EXPORT_STATUSES }).notNull().default('pending'),
    contentEnc: text('content_enc'),
    bytes: integer('bytes'),
    error: text('error'),
    createdAt: createdAt(),
    readyAt: timestamp('ready_at', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
  },
  (t) => [
    index('data_exports_user_idx').on(t.userId, t.createdAt.desc()),
    index('data_exports_expiry_idx')
      .on(t.expiresAt)
      .where(sql`${t.contentEnc} is not null`),
  ],
);

export const DELETION_METHODS = ['password', 'otp'] as const;

/**
 * Account deletions: the account is closed at once; the personal data is anonymised right after
 * (and by the hourly sweep if that step did not finish). Holds no personal data itself.
 */
export const deletionRequests = pgTable(
  'deletion_requests',
  {
    id: idColumn(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    method: text('method', { enum: DELETION_METHODS }).notNull(),
    requestedAt: timestamp('requested_at', { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('deletion_requests_user_uq').on(t.userId),
    index('deletion_requests_open_idx')
      .on(t.requestedAt)
      .where(sql`${t.completedAt} is null`),
  ],
);

export type Consent = typeof consents.$inferSelect;
export type DataExport = typeof dataExports.$inferSelect;
export type DeletionRequest = typeof deletionRequests.$inferSelect;

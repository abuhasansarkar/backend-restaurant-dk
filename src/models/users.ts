import { sql } from 'drizzle-orm';
import {
  bigint,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import type { NotificationPreferences } from '../config/notifications.js';
import { citext, createdAt, idColumn, updatedAt } from './columns.js';

export const USER_STATUSES = ['active', 'blocked', 'deleted'] as const;
export const LOCALES = ['da', 'en'] as const;
/** person: a human; device: a shared kitchen screen login (F15), no personal data, no password. */
export const USER_KINDS = ['person', 'device'] as const;
export const ADMIN_ROLES = ['super', 'support', 'sales'] as const;

export type Locale = (typeof LOCALES)[number];
export type UserKind = (typeof USER_KINDS)[number];
export type AdminRole = (typeof ADMIN_ROLES)[number];

/**
 * Every person who signs in (customers, merchant staff, admins). Role-specific data lives in
 * `customers`, `admin_users` and (F03) merchant memberships.
 */
export const users = pgTable(
  'users',
  {
    id: idColumn(),
    email: citext('email'),
    emailVerifiedAt: timestamp('email_verified_at', { withTimezone: true }),
    /** F31: a new address waiting for its code; the current one stays in use until then. */
    pendingEmail: citext('pending_email'),
    phoneE164: text('phone_e164'),
    phoneVerifiedAt: timestamp('phone_verified_at', { withTimezone: true }),
    passwordHash: text('password_hash'),
    firstName: text('first_name'),
    lastName: text('last_name'),
    locale: text('locale', { enum: LOCALES }).notNull().default('da'),
    /** M20: the user's own alert switches (missing keys = default, see preferencesOf). */
    notificationPrefs: jsonb('notification_prefs')
      .$type<Partial<NotificationPreferences>>()
      .notNull()
      .default({}),
    status: text('status', { enum: USER_STATUSES }).notNull().default('active'),
    kind: text('kind', { enum: USER_KINDS }).notNull().default('person'),
    lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('users_email_uq').on(t.email),
    // A phone number belongs to at most one account once verified.
    uniqueIndex('users_verified_phone_uq')
      .on(t.phoneE164)
      .where(sql`${t.phoneVerifiedAt} is not null`),
  ],
);

export const customers = pgTable('customers', {
  userId: uuid('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  noShowCount: integer('no_show_count').notNull().default(0),
  marketingConsentAt: timestamp('marketing_consent_at', { withTimezone: true }),
  createdAt: createdAt(),
});

export const adminUsers = pgTable('admin_users', {
  userId: uuid('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  role: text('role', { enum: ADMIN_ROLES }).notNull(),
  /** AES-256-GCM encrypted base32 TOTP secret. */
  totpSecretEnc: text('totp_secret_enc').notNull(),
  /** Last accepted TOTP time step: prevents replaying a code within its validity window. */
  totpLastStep: bigint('totp_last_step', { mode: 'number' }),
  createdAt: createdAt(),
});

export type User = typeof users.$inferSelect;
export type AdminUser = typeof adminUsers.$inferSelect;

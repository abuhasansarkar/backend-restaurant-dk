import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { citext, createdAt, idColumn } from './columns.js';
import { users } from './users.js';

/**
 * Refresh tokens, rotated on every use. All tokens from one login share a `family_id`; reusing an
 * already-used token revokes the whole family (stolen-token detection).
 */
export const refreshTokens = pgTable(
  'refresh_tokens',
  {
    id: idColumn(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    familyId: uuid('family_id').notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    /** Session passed admin TOTP (second factor). */
    mfa: boolean('mfa').notNull().default(false),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    userAgent: text('user_agent'),
    ip: text('ip'),
    createdAt: createdAt(),
  },
  (t) => [
    index('refresh_tokens_user_idx').on(t.userId),
    index('refresh_tokens_family_idx').on(t.familyId),
    index('refresh_tokens_expires_idx').on(t.expiresAt),
  ],
);

/** reauth (F22): confirms deleting the account or exporting data, to the account's verified phone. */
export const PHONE_OTP_PURPOSES = ['verify_phone', 'guest_checkout', 'reauth'] as const;
export type PhoneOtpPurpose = (typeof PHONE_OTP_PURPOSES)[number];
/**
 * Codes sent by email, bound to the user (no phone). verify_email: the code in the verification
 * email. change_email (F31): sent to the new address before it replaces the old one.
 */
export const EMAIL_OTP_PURPOSES = ['verify_email', 'change_email'] as const;
export type EmailOtpPurpose = (typeof EMAIL_OTP_PURPOSES)[number];
export const OTP_PURPOSES = [...PHONE_OTP_PURPOSES, ...EMAIL_OTP_PURPOSES] as const;
export type OtpPurpose = (typeof OTP_PURPOSES)[number];

/**
 * One-time codes: SMS codes to a phone, and the email verification code of a user. Only an HMAC
 * of the code is stored.
 */
export const otpCodes = pgTable(
  'otp_codes',
  {
    id: idColumn(),
    /** Null for codes sent by email, set for every SMS code. */
    phoneE164: text('phone_e164'),
    purpose: text('purpose', { enum: OTP_PURPOSES }).notNull(),
    /** verify_phone, reauth, verify_email: the user the code is for (it only works for them). */
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
    codeHash: text('code_hash').notNull(),
    attempts: integer('attempts').notNull().default(0),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
    ip: text('ip'),
    createdAt: createdAt(),
  },
  (t) => [
    index('otp_codes_lookup_idx').on(t.phoneE164, t.purpose, t.createdAt),
    index('otp_codes_expires_idx').on(t.expiresAt),
    index('otp_codes_user_lookup_idx')
      .on(t.userId, t.purpose, t.createdAt)
      .where(sql`${t.userId} is not null`),
    check(
      'otp_codes_channel',
      sql`case when ${t.purpose} in ('verify_email', 'change_email') then ${t.phoneE164} is null and ${t.userId} is not null else ${t.phoneE164} is not null end`,
    ),
  ],
);

export const EMAIL_TOKEN_PURPOSES = ['verify_email', 'reset_password'] as const;
export type EmailTokenPurpose = (typeof EMAIL_TOKEN_PURPOSES)[number];

export const emailTokens = pgTable(
  'email_tokens',
  {
    id: idColumn(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    purpose: text('purpose', { enum: EMAIL_TOKEN_PURPOSES }).notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    index('email_tokens_user_idx').on(t.userId, t.purpose),
    index('email_tokens_expires_idx').on(t.expiresAt),
  ],
);

export type RefreshToken = typeof refreshTokens.$inferSelect;
export type OtpCode = typeof otpCodes.$inferSelect;

/** Sign-in providers besides email + password (F02 §13). */
export const IDENTITY_PROVIDERS = ['google', 'apple'] as const;
export type IdentityProvider = (typeof IDENTITY_PROVIDERS)[number];

/**
 * An outside account (Google, Apple) linked to a user. `subject` is the provider's stable id for the
 * person (Google `sub`), never the email, which can change. One account per provider per user.
 */
export const userIdentities = pgTable(
  'user_identities',
  {
    id: idColumn(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    provider: text('provider', { enum: IDENTITY_PROVIDERS }).notNull(),
    subject: text('subject').notNull(),
    /** The provider's email when linked (for support and the data export). */
    email: citext('email'),
    /**
     * F36: Apple's refresh token, AES-256-GCM encrypted. Only used to revoke the sign-in at Apple
     * when the account is deleted (App Store rule).
     */
    refreshTokenEnc: text('refresh_token_enc'),
    createdAt: createdAt(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('user_identities_subject_uq').on(t.provider, t.subject),
    uniqueIndex('user_identities_user_provider_uq').on(t.userId, t.provider),
  ],
);

export type UserIdentity = typeof userIdentities.$inferSelect;

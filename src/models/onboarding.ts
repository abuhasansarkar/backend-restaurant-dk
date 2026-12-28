import { sql } from 'drizzle-orm';
import {
  date,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { createdAt, idColumn, updatedAt } from './columns.js';
import { merchants, restaurants } from './merchants.js';
import { users } from './users.js';

export const POS_DEVICE_STATUSES = ['pending', 'verified', 'rejected', 'inactive'] as const;
export const APPLICATION_STATUSES = ['pending', 'approved', 'rejected'] as const;
/** Result of comparing a claimed terminal with our sales records. */
export const POS_MATCH_RESULTS = [
  'match',
  'cvr_mismatch',
  'invoice_mismatch',
  'not_found',
] as const;

export type PosDeviceStatus = (typeof POS_DEVICE_STATUSES)[number];
export type ApplicationStatus = (typeof APPLICATION_STATUSES)[number];
export type PosMatchResult = (typeof POS_MATCH_RESULTS)[number];

/** Terminals we sold (imported from the sales/ERP system as CSV, F05 §2). */
export const soldTerminals = pgTable(
  'sold_terminals',
  {
    id: idColumn(),
    provider: text('provider').notNull(),
    serialNo: text('serial_no').notNull(),
    invoiceNo: text('invoice_no').notNull(),
    soldToCvr: text('sold_to_cvr'),
    soldAt: date('sold_at'),
    importedBatchId: uuid('imported_batch_id').notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex('sold_terminals_provider_serial_uq').on(t.provider, t.serialNo)],
);

/** A terminal claimed by a merchant. Status: pending → verified | rejected; verified → inactive. */
export const posDevices = pgTable(
  'pos_devices',
  {
    id: idColumn(),
    merchantId: uuid('merchant_id')
      .notNull()
      .references(() => merchants.id, { onDelete: 'cascade' }),
    restaurantId: uuid('restaurant_id').references(() => restaurants.id, { onDelete: 'set null' }),
    provider: text('provider').notNull(),
    serialNo: text('serial_no').notNull(),
    invoiceNo: text('invoice_no').notNull(),
    /** The provider's terminal id, filled when the integration exists (F24). */
    terminalId: text('terminal_id'),
    status: text('status', { enum: POS_DEVICE_STATUSES }).notNull().default('pending'),
    matchResult: text('match_result', { enum: POS_MATCH_RESULTS }).notNull(),
    statusReason: text('status_reason'),
    verifiedAt: timestamp('verified_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    // A serial belongs to one merchant; a rejected claim frees it (F05 §3).
    uniqueIndex('pos_devices_provider_serial_uq')
      .on(t.provider, t.serialNo)
      .where(sql`${t.status} <> 'rejected'`),
    index('pos_devices_merchant_idx').on(t.merchantId),
    // F24: a vendor terminal id is connected to one device (transactions are routed by it).
    uniqueIndex('pos_devices_provider_terminal_uq')
      .on(t.provider, t.terminalId)
      .where(sql`${t.terminalId} is not null and ${t.status} <> 'rejected'`),
  ],
);

export interface ApplicationChecklist {
  cvrVerified: boolean;
  /** null = the register did not confirm it (no answer, or no such company). */
  cvrActive: boolean | null;
  companyName: string;
  /** The applicant typed the company details. Missing on applications from before 2026-12-28. */
  enteredManually?: boolean;
  /** What the CVR register said at application time, to compare with typed details. */
  register?: { result: 'found' | 'not_found' | 'unavailable'; name: string | null };
  posMatches: { posDeviceId: string; serialNo: string; matchResult: PosMatchResult }[];
}

export const merchantApplications = pgTable(
  'merchant_applications',
  {
    id: idColumn(),
    merchantId: uuid('merchant_id')
      .notNull()
      .references(() => merchants.id, { onDelete: 'cascade' }),
    submittedBy: uuid('submitted_by')
      .notNull()
      .references(() => users.id),
    status: text('status', { enum: APPLICATION_STATUSES }).notNull().default('pending'),
    checklist: jsonb('checklist').$type<ApplicationChecklist>().notNull(),
    reviewedBy: uuid('reviewed_by').references(() => users.id),
    reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
    /** Rejection reason, or the approval note (required when a terminal did not match). */
    reason: text('reason'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    // History is kept (re-applications after a rejection); only one may be pending.
    uniqueIndex('merchant_applications_one_pending_uq')
      .on(t.merchantId)
      .where(sql`${t.status} = 'pending'`),
    index('merchant_applications_status_idx').on(t.status, t.createdAt),
    index('merchant_applications_submitted_by_idx').on(t.submittedBy),
  ],
);

/** P2B Regulation: which terms version a merchant accepted, when and from where. */
export const termsAcceptances = pgTable(
  'terms_acceptances',
  {
    id: idColumn(),
    merchantId: uuid('merchant_id')
      .notNull()
      .references(() => merchants.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    termsVersion: text('terms_version').notNull(),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }).notNull().defaultNow(),
    ip: text('ip'),
  },
  (t) => [index('terms_acceptances_merchant_idx').on(t.merchantId)],
);

export type PosDevice = typeof posDevices.$inferSelect;
export type MerchantApplication = typeof merchantApplications.$inferSelect;

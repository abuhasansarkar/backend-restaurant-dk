import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { MATCH_TYPES } from '../config/pos.js';
import {
  TERMINAL_TX_METHODS,
  TERMINAL_TX_STATUSES,
} from '../integrations/pos/terminal-provider.js';
import { createdAt, idColumn, updatedAt } from './columns.js';
import { merchants, restaurants } from './merchants.js';
import { posDevices } from './onboarding.js';
import { payments } from './orders.js';
import { users } from './users.js';

/** POS terminal integration (F24, L1: transaction import and matching). */

/** Terminal transactions from the vendor (webhook or import); the same one twice is one row. */
export const terminalTransactions = pgTable(
  'terminal_transactions',
  {
    id: idColumn(),
    provider: text('provider').notNull(),
    providerTxId: text('provider_tx_id').notNull(),
    merchantId: uuid('merchant_id')
      .notNull()
      .references(() => merchants.id, { onDelete: 'cascade' }),
    /** The connected terminal's restaurant when the transaction arrived. */
    restaurantId: uuid('restaurant_id').references(() => restaurants.id, { onDelete: 'set null' }),
    posDeviceId: uuid('pos_device_id').references(() => posDevices.id, { onDelete: 'set null' }),
    terminalId: text('terminal_id').notNull(),
    amountOre: integer('amount_ore').notNull(),
    currency: text('currency', { enum: ['DKK'] })
      .notNull()
      .default('DKK'),
    method: text('method', { enum: TERMINAL_TX_METHODS }).notNull(),
    status: text('status', { enum: TERMINAL_TX_STATUSES }).notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
    reference: text('reference'),
    maskedPan: text('masked_pan'),
    source: text('source', { enum: ['webhook', 'import'] }).notNull(),
    /** Set when a person unmatched it: the automatic matcher leaves it to the manual queue. */
    autoMatchDisabled: boolean('auto_match_disabled').notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('terminal_transactions_provider_tx_uq').on(t.provider, t.providerTxId),
    index('terminal_transactions_restaurant_idx').on(t.restaurantId, t.occurredAt.desc()),
    // AD12: each terminal's last transaction in the admin list.
    index('terminal_transactions_device_idx').on(t.posDeviceId, t.occurredAt.desc()),
    check('terminal_transactions_amount', sql`${t.amountOre} between 0 and 10000000`),
  ],
);

/**
 * A terminal transaction confirms (part of) a payment's terminal collection. One transaction
 * matches at most one payment; a payment can have several (split payments). Never changes amounts.
 */
export const paymentMatches = pgTable(
  'payment_matches',
  {
    id: idColumn(),
    paymentId: uuid('payment_id')
      .notNull()
      .references(() => payments.id, { onDelete: 'cascade' }),
    terminalTransactionId: uuid('terminal_transaction_id')
      .notNull()
      .references(() => terminalTransactions.id, { onDelete: 'cascade' }),
    matchType: text('match_type', { enum: MATCH_TYPES }).notNull(),
    matchedBy: uuid('matched_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('payment_matches_tx_uq').on(t.terminalTransactionId),
    index('payment_matches_payment_idx').on(t.paymentId),
  ],
);

/** Vendor access per merchant (API key or OAuth tokens), AES-256-GCM encrypted; import cursor. */
export const posCredentials = pgTable(
  'pos_credentials',
  {
    merchantId: uuid('merchant_id')
      .notNull()
      .references(() => merchants.id, { onDelete: 'cascade' }),
    provider: text('provider').notNull(),
    dataEnc: text('data_enc'),
    /** Transactions up to here were imported (the next import starts a little before it). */
    importedUntil: timestamp('imported_until', { withTimezone: true }),
    lastImportAt: timestamp('last_import_at', { withTimezone: true }),
    lastError: text('last_error'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [primaryKey({ columns: [t.merchantId, t.provider] })],
);

export type TerminalTransaction = typeof terminalTransactions.$inferSelect;
export type PaymentMatch = typeof paymentMatches.$inferSelect;

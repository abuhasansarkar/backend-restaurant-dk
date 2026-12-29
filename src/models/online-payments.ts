import { sql } from 'drizzle-orm';
import {
  boolean,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import {
  ONLINE_METHODS,
  PAYMENT_ACCOUNT_STATUSES,
} from '../integrations/payments/payment-provider.js';
import { createdAt, idColumn, updatedAt } from './columns.js';
import { restaurants } from './merchants.js';
import { checkouts } from './orders.js';

/** Online payments (F25). */

/**
 * A restaurant's connected account at a PSP. The restaurant is the merchant of record; it takes
 * online payments only while `charges_enabled` (the PSP's KYC decides).
 */
export const paymentAccounts = pgTable(
  'payment_accounts',
  {
    id: idColumn(),
    restaurantId: uuid('restaurant_id')
      .notNull()
      .references(() => restaurants.id, { onDelete: 'cascade' }),
    provider: text('provider').notNull(),
    accountId: text('account_id').notNull(),
    status: text('status', { enum: PAYMENT_ACCOUNT_STATUSES }).notNull().default('pending'),
    chargesEnabled: boolean('charges_enabled').notNull().default(false),
    payoutsEnabled: boolean('payouts_enabled').notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('payment_accounts_restaurant_provider_uq').on(t.restaurantId, t.provider),
    uniqueIndex('payment_accounts_provider_account_uq').on(t.provider, t.accountId),
  ],
);

export const PAYMENT_SESSION_STATUSES = ['open', 'completed', 'expired', 'failed'] as const;

/** A PSP-hosted payment page for a checkout's online orders (one charge per restaurant order). */
export const paymentSessions = pgTable(
  'payment_sessions',
  {
    id: idColumn(),
    checkoutId: uuid('checkout_id')
      .notNull()
      .references(() => checkouts.id, { onDelete: 'cascade' }),
    provider: text('provider').notNull(),
    providerSessionId: text('provider_session_id').notNull(),
    method: text('method', { enum: ONLINE_METHODS }).notNull(),
    url: text('url').notNull(),
    status: text('status', { enum: PAYMENT_SESSION_STATUSES }).notNull().default('open'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    /** The customer's order confirmation went out (once, at the first verified payment). */
    confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('payment_sessions_provider_session_uq').on(t.provider, t.providerSessionId),
    // At most one open page per checkout.
    uniqueIndex('payment_sessions_open_uq')
      .on(t.checkoutId)
      .where(sql`${t.status} = 'open'`),
    index('payment_sessions_open_expiry_idx')
      .on(t.expiresAt)
      .where(sql`${t.status} = 'open'`),
  ],
);

/** Every verified PSP event once: a replay or a retry is a no-op. Ids and amounts only. */
export const webhookEvents = pgTable(
  'webhook_events',
  {
    id: idColumn(),
    provider: text('provider').notNull(),
    eventId: text('event_id').notNull(),
    type: text('type').notNull(),
    /** What the event changed (counts and ids), for support. */
    result: jsonb('result').$type<Record<string, unknown>>().notNull().default({}),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('webhook_events_provider_event_uq').on(t.provider, t.eventId),
    index('webhook_events_created_idx').on(t.createdAt),
  ],
);

export type PaymentAccount = typeof paymentAccounts.$inferSelect;
export type PaymentSession = typeof paymentSessions.$inferSelect;

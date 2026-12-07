import { index, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { createdAt, idColumn } from './columns.js';
import { merchants, restaurants } from './merchants.js';

/** One VAT rate in a statement or report: gross incl. VAT and the VAT in it. */
export interface VatTotal {
  rateBp: number;
  grossOre: number;
  vatOre: number;
}

/** The figures of a month (F20 §3). Frozen when generated; later corrections land in later months. */
export interface StatementFigures {
  from: string;
  to: string;
  orders: {
    total: number;
    completed: number;
    /** Rejected, expired or cancelled. */
    lost: number;
    /** Not finished yet when the figures were made. */
    open: number;
    lostOre: number;
    byStatus: Record<string, number>;
  };
  grossOre: number;
  itemsOre: number;
  deliveryFeesOre: number;
  serviceFeesOre: number;
  discountsOre: number;
  refundsOre: number;
  processingFeesOre: number;
  commissionOre: number;
  netOre: number;
  vat: VatTotal[];
  averageOrderOre: number;
  /** How the completed orders were paid (F17 collections). */
  payments: {
    cashOre: number;
    terminalOre: number;
    tipsOre: number;
    uncollectedOre: number;
    unpaidOre: number;
  };
}

/** A restaurant's monthly statement (`period` = YYYY-MM, Copenhagen business days). */
export const merchantStatements = pgTable(
  'merchant_statements',
  {
    id: idColumn(),
    restaurantId: uuid('restaurant_id')
      .notNull()
      .references(() => restaurants.id, { onDelete: 'cascade' }),
    merchantId: uuid('merchant_id')
      .notNull()
      .references(() => merchants.id, { onDelete: 'cascade' }),
    period: text('period').notNull(),
    figures: jsonb('figures').$type<StatementFigures>().notNull(),
    generatedAt: timestamp('generated_at', { withTimezone: true }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('merchant_statements_restaurant_period_uq').on(t.restaurantId, t.period),
    index('merchant_statements_merchant_idx').on(t.merchantId, t.period),
  ],
);

export type MerchantStatement = typeof merchantStatements.$inferSelect;

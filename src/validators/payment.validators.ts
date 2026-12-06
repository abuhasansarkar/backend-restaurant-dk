import { z } from 'zod';
import { TERMINAL_REF_MAX } from '../config/delivery.js';
import {
  COLLECTION_KINDS,
  MAX_AMOUNT_ORE,
  REFUND_REASON_MAX,
  REFUND_REASON_MIN,
  SUMMARY_MAX_DAYS,
} from '../config/payments.js';
import type { Collection } from '../services/payment-collect.js';
import { addDays } from '../utils/time.js';
import { collectionParts } from './delivery.validators.js';

const amount = z.number().int().min(0).max(MAX_AMOUNT_ORE);
const date = z.iso.date();

/** Paid at the counter: one method with the amount received, or a split. */
export const markPaidBody = z.union([
  z.object({
    method: z.enum(COLLECTION_KINDS),
    amountOre: amount,
    terminalRef: z.string().trim().min(1).max(TERMINAL_REF_MAX).optional(),
  }),
  z.object({ collections: collectionParts }),
]);

export const refundBody = z.object({
  amountOre: z.number().int().min(1).max(MAX_AMOUNT_ORE),
  reason: z.string().trim().min(REFUND_REASON_MIN).max(REFUND_REASON_MAX),
});

export const shiftParams = z.object({ restaurantId: z.uuid(), shiftId: z.uuid() });

export const shiftsQuery = z.object({
  /** A Copenhagen date (default today); ignored for `to_reconcile`. */
  date: date.optional(),
  status: z.enum(['all', 'open', 'to_reconcile', 'reconciled']).default('all'),
});

export const reconcileBody = z.object({
  handedInCashOre: amount,
  note: z.string().trim().max(300).optional(),
});

export const adjustmentBody = z.object({
  /** + more cash handed in after all; − a correction the other way. */
  amountOre: z
    .number()
    .int()
    .min(-MAX_AMOUNT_ORE)
    .max(MAX_AMOUNT_ORE)
    .refine((v) => v !== 0, 'Must not be 0'),
  reason: z.string().trim().min(REFUND_REASON_MIN).max(REFUND_REASON_MAX),
});

/** Copenhagen dates, inclusive; default today; at most SUMMARY_MAX_DAYS. */
export const summaryQuery = z
  .object({ from: date.optional(), to: date.optional() })
  .refine((q) => !q.from || !q.to || q.from <= q.to, {
    message: '`from` must not be after `to`',
    path: ['from'],
  })
  .refine((q) => !q.from || !q.to || addDays(q.from, SUMMARY_MAX_DAYS - 1) >= q.to, {
    message: `At most ${SUMMARY_MAX_DAYS} days`,
    path: ['to'],
  });

export type MarkPaidBody = z.infer<typeof markPaidBody>;
export type RefundBody = z.infer<typeof refundBody>;
export type ShiftsQuery = z.infer<typeof shiftsQuery>;
export type ReconcileBody = z.infer<typeof reconcileBody>;
export type AdjustmentBody = z.infer<typeof adjustmentBody>;
export type SummaryQuery = z.infer<typeof summaryQuery>;

export function markPaidCollections(body: MarkPaidBody): Collection[] {
  if ('collections' in body) return body.collections;
  return [{ method: body.method, amountOre: body.amountOre, terminalRef: body.terminalRef }];
}

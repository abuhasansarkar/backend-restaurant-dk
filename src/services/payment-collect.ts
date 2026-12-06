import { eq } from 'drizzle-orm';
import { CASH_ROUNDING_TOLERANCE_ORE, PAYMENT_EVENTS, TIPS_ALLOWED } from '../config/payments.js';
import { paymentTransactions } from '../models/delivery.js';
import { payments, type Payment } from '../models/orders.js';
import type { DbOrTx } from '../repositories/users.repository.js';
import { AppError } from '../utils/errors.js';
import { enqueueEvent } from './outbox.service.js';

/** One part of what the customer paid at the door or the counter. */
export interface Collection {
  method: 'cash' | 'terminal';
  amountOre: number;
  terminalRef?: string | null | undefined;
}

export const PaymentErrors = {
  stateConflict: (status: string, detail = 'The payment cannot change like that now') =>
    new AppError('PAYMENT_STATE_CONFLICT', 409, detail, { status }),
  refundExceedsPaid: (refundableOre: number) =>
    new AppError('REFUND_EXCEEDS_PAID', 409, 'More than what was paid and not yet refunded', {
      refundableOre,
    }),
  shiftOpen: () => new AppError('SHIFT_OPEN', 409, 'The driver has not ended this shift yet', {}),
  shiftLocked: () =>
    new AppError('SHIFT_LOCKED', 409, 'This shift is reconciled; use an adjustment', {}),
  shiftNotReconciled: () =>
    new AppError('SHIFT_NOT_RECONCILED', 409, 'Reconcile the shift before adjusting it', {}),
};

/** Payments that can still be collected (an uncollected one when the customer pays later). */
export const COLLECTABLE: readonly string[] = ['unpaid', 'uncollected'];

/**
 * Whether a collected-vs-due difference needs a look (F17 §3): short payments always; more
 * than due only when tips are off; cash within the 50-øre rounding never.
 */
export function needsReview(differenceOre: number, collections: readonly Collection[]) {
  if (differenceOre === 0) return false;
  const allCash = collections.every((c) => c.method === 'cash');
  if (allCash && Math.abs(differenceOre) <= CASH_ROUNDING_TOLERANCE_ORE) return false;
  return differenceOre < 0 || !TIPS_ALLOWED;
}

export const collectionMethodOf = (collections: readonly Collection[]) => {
  const kinds = new Set(collections.map((c) => c.method));
  return kinds.size > 1 ? ('mixed' as const) : collections[0]!.method;
};

/**
 * Records what the customer paid: one transaction per part, the payment becomes `paid` with at
 * most the amount due (more is a tip, kept as the difference), and `payment.paid` is queued.
 * The caller holds the payment row lock and has checked who may do this.
 */
export async function recordCollection(
  tx: DbOrTx,
  input: {
    payment: Payment;
    collections: readonly Collection[];
    confirmedBy: 'driver' | 'cashier';
    recordedBy: string;
    shiftId?: string | null;
    assignmentId?: string | null;
    now: Date;
  },
): Promise<Payment> {
  const { payment, collections, now } = input;
  if (!COLLECTABLE.includes(payment.status)) throw PaymentErrors.stateConflict(payment.status);
  const collected = collections.reduce((sum, c) => sum + c.amountOre, 0);
  const differenceOre = collected - payment.amountDueOre;
  await tx.insert(paymentTransactions).values(
    collections.map((c) => ({
      paymentId: payment.id,
      restaurantId: payment.restaurantId,
      type: c.method === 'cash' ? ('cash_collection' as const) : ('terminal_collection' as const),
      amountOre: c.amountOre,
      terminalRef: c.terminalRef ?? null,
      shiftId: input.shiftId ?? null,
      assignmentId: input.assignmentId ?? null,
      recordedBy: input.recordedBy,
      createdAt: now,
    })),
  );
  const review = needsReview(differenceOre, collections);
  const [updated] = await tx
    .update(payments)
    .set({
      status: 'paid',
      amountPaidOre: Math.min(collected, payment.amountDueOre),
      collectionMethod: collectionMethodOf(collections),
      collectionDifferenceOre: differenceOre,
      needsReview: review,
      paidConfirmedBy: input.confirmedBy,
      paidAt: now,
      updatedAt: now,
    })
    .where(eq(payments.id, payment.id))
    .returning();
  await enqueueEvent(tx, {
    aggregate: 'payment',
    aggregateId: payment.id,
    eventType: PAYMENT_EVENTS.paid,
    payload: {
      paymentId: payment.id,
      orderId: payment.restaurantOrderId,
      restaurantId: payment.restaurantId,
      method: updated!.collectionMethod,
      amountDueOre: payment.amountDueOre,
      collectedOre: collected,
      differenceOre,
      needsReview: review,
      confirmedBy: input.confirmedBy,
    },
  });
  return updated!;
}

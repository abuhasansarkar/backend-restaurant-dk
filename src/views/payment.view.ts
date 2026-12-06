import type { Refund } from '../models/delivery.js';
import type { ShiftDetail, ShiftSummary } from '../services/payment.service.js';

const iso = (d: Date | null | undefined) => d?.toISOString() ?? null;

/**
 * A driver shift with its cash: while open or unreconciled the expected cash is live; at
 * reconciliation it is frozen. `adjustedDifferenceOre` includes the owner's later corrections.
 */
export function shiftSummaryView(s: ShiftSummary) {
  const { shift } = s;
  const expected = shift.expectedCashOre ?? s.cashOre;
  return {
    id: shift.id,
    restaurantId: shift.restaurantId,
    driver: { userId: shift.driverUserId, name: s.driverName },
    status: shift.reconciledAt ? 'reconciled' : shift.endedAt ? 'ended' : 'open',
    startedAt: shift.startedAt.toISOString(),
    endedAt: iso(shift.endedAt),
    startedBy: shift.startedBy,
    endedBy: shift.endedBy,
    collections: s.collections,
    terminalOre: s.terminalOre,
    cash: {
      expectedOre: expected,
      handedInOre: shift.handedInCashOre,
      differenceOre: shift.differenceOre,
      adjustmentsOre: s.adjustmentsOre,
      adjustedDifferenceOre:
        shift.differenceOre === null ? null : shift.differenceOre + s.adjustmentsOre,
    },
    needsReview: shift.needsReview,
    reconciledAt: iso(shift.reconciledAt),
    reconciledBy: shift.reconciledBy,
    note: shift.reconciliationNote,
  };
}

export const shiftDetailView = (s: ShiftDetail) => ({
  ...shiftSummaryView(s),
  transactions: s.transactions.map((t) => ({
    id: t.id,
    type: t.type,
    amountOre: t.amountOre,
    terminalRef: t.terminalRef,
    reason: t.reason,
    order: t.orderId ? { id: t.orderId, orderNumber: t.orderNumber } : null,
    recordedBy: t.recordedBy,
    createdAt: t.createdAt.toISOString(),
  })),
});

export const refundView = (r: Refund) => ({
  id: r.id,
  orderId: r.restaurantOrderId,
  amountOre: r.amountOre,
  reason: r.reason,
  handled: r.handled,
  recordedBy: r.recordedBy,
  createdAt: r.createdAt.toISOString(),
});

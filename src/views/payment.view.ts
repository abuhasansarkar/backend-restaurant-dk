import { mobilePayName } from '../config/online-payments.js';
import type { Refund } from '../models/delivery.js';
import type { ExportRow, ShiftDetail, ShiftSummary } from '../services/payment.service.js';
import { oreToKrCell, toCsv } from '../utils/csv.js';
import { toCopenhagenParts } from '../utils/time.js';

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
  method: r.method,
  recordedBy: r.recordedBy,
  createdAt: r.createdAt.toISOString(),
});

// ---------- CSV export for the accountant (F17) ----------

export const PAYMENT_CSV_LABELS = {
  da: {
    headers: [
      'Dato',
      'Tid',
      'Ordrenr.',
      'Levering/afhentning',
      'Betalingsform',
      'Status',
      'Til betaling (kr)',
      'Betalt (kr)',
      'Refunderet (kr)',
      'Kontant (kr)',
      'Kort/terminal (kr)',
      'Difference (kr)',
      'Til gennemsyn',
      'Terminalref.',
      'Betalt',
    ],
    fulfilment: { delivery: 'Levering', pickup: 'Afhentning' } as Record<string, string>,
    method: {
      pay_on_delivery: 'Betaling ved levering',
      pay_at_pickup: 'Betaling ved afhentning',
      online_card: 'Online kort',
      online_mobilepay: 'Online MobilePay',
    } as Record<string, string>,
    status: {
      unpaid: 'Ikke betalt',
      pending: 'Afventer',
      paid: 'Betalt',
      failed: 'Fejlet',
      uncollected: 'Ikke opkrævet',
      cancelled: 'Annulleret',
      partially_refunded: 'Delvist refunderet',
      refunded: 'Refunderet',
    } as Record<string, string>,
    yes: 'Ja',
    no: 'Nej',
  },
  en: {
    headers: [
      'Date',
      'Time',
      'Order no.',
      'Fulfilment',
      'Payment method',
      'Status',
      'Due (DKK)',
      'Paid (DKK)',
      'Refunded (DKK)',
      'Cash (DKK)',
      'Card/terminal (DKK)',
      'Difference (DKK)',
      'Needs review',
      'Terminal ref.',
      'Paid at',
    ],
    fulfilment: {} as Record<string, string>,
    method: {} as Record<string, string>,
    status: {} as Record<string, string>,
    yes: 'Yes',
    no: 'No',
  },
};

/** A payment method's export label; MobilePay is called Vipps from the rebrand date (F25). */
export function methodLabel(lang: 'da' | 'en', method: string, at: Date): string {
  const label = PAYMENT_CSV_LABELS[lang].method[method] ?? method;
  return method === 'online_mobilepay' ? label.replace('MobilePay', mobilePayName(at)) : label;
}

/** The accountant's export: one row per order, Copenhagen local times, amounts in kroner. */
export function paymentsCsv(rows: readonly ExportRow[], lang: 'da' | 'en'): string {
  const l = PAYMENT_CSV_LABELS[lang];
  const local = (d: Date) => toCopenhagenParts(d);
  const stamp = (d: Date | null) => (d ? `${local(d).date} ${local(d).time}` : null);
  return toCsv([
    l.headers,
    ...rows.map((r) => [
      local(r.createdAt).date,
      local(r.createdAt).time,
      r.orderNumber,
      l.fulfilment[r.fulfilment] ?? r.fulfilment,
      methodLabel(lang, r.method, r.createdAt),
      l.status[r.status] ?? r.status,
      oreToKrCell(r.amountDueOre),
      oreToKrCell(r.amountPaidOre),
      oreToKrCell(r.amountRefundedOre),
      oreToKrCell(r.cashOre),
      oreToKrCell(r.terminalOre),
      oreToKrCell(r.differenceOre),
      r.needsReview ? l.yes : l.no,
      r.terminalRefs,
      stamp(r.paidAt),
    ]),
  ]);
}

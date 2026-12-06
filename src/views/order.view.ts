import type { PaymentTransaction } from '../models/delivery.js';
import type { Payment } from '../models/orders.js';
import type { MerchantOrderDetail, MerchantOrderParts } from '../services/order.service.js';
import { orderView } from './checkout.view.js';

const iso = (d: Date | null | undefined) => d?.toISOString() ?? null;

/** What staff see: the customer view plus contact, internal note and lifecycle times. */
export const merchantOrderView = (o: MerchantOrderParts) => ({
  ...orderView(o),
  contact: o.order.contact,
  cancelNote: o.order.cancelNote,
  prepMinutes: o.order.prepMinutes,
  scheduled: o.order.scheduledFor !== null,
  releasedAt: iso(o.order.releasedAt),
  escalatedAt: iso(o.order.escalatedAt),
  closedAt: iso(o.order.closedAt),
  /** The current (or last finished) driver assignment of a delivery order (F16). */
  delivery: o.delivery,
  payment: o.payment ? merchantPaymentView(o.payment) : null,
});

/** Staff see how it was collected and whether the difference needs a look (F17). */
export const merchantPaymentView = (p: Payment) => ({
  method: p.method,
  status: p.status,
  amountDueOre: p.amountDueOre,
  amountPaidOre: p.amountPaidOre,
  amountRefundedOre: p.amountRefundedOre,
  collectionMethod: p.collectionMethod,
  collectionDifferenceOre: p.collectionDifferenceOre,
  needsReview: p.needsReview,
  paidConfirmedBy: p.paidConfirmedBy,
  paidAt: iso(p.paidAt),
});

export const merchantOrderDetailView = (d: MerchantOrderDetail) => ({
  ...merchantOrderView(d),
  history: d.history.map((h) => ({
    from: h.fromStatus,
    to: h.toStatus,
    actorRole: h.actorRole,
    reason: h.reason,
    at: h.createdAt.toISOString(),
  })),
  transactions: d.transactions.map(transactionView),
  refunds: d.refunds.map((r) => ({
    id: r.id,
    amountOre: r.amountOre,
    reason: r.reason,
    handled: r.handled,
    recordedBy: r.recordedBy,
    createdAt: r.createdAt.toISOString(),
  })),
});

export const transactionView = (t: PaymentTransaction) => ({
  id: t.id,
  type: t.type,
  amountOre: t.amountOre,
  terminalRef: t.terminalRef,
  reason: t.reason,
  shiftId: t.shiftId,
  recordedBy: t.recordedBy,
  createdAt: t.createdAt.toISOString(),
});

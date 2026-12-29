import type { PaymentTransaction } from '../models/delivery.js';
import type { Payment } from '../models/orders.js';
import type { MerchantOrderDetail, MerchantOrderParts } from '../services/order.service.js';
import { CONTACT_VISIBLE_HOURS } from '../config/privacy.js';
import type { RestaurantOrder } from '../models/orders.js';
import { maskPhone } from '../utils/phone.js';
import { orderView } from './checkout.view.js';

const iso = (d: Date | null | undefined) => d?.toISOString() ?? null;

/** D15 (F22): staff see the customer's phone and full address until 24 h after the order ended. */
export function contactVisible(order: Pick<RestaurantOrder, 'closedAt'>, now = new Date()) {
  return (
    !order.closedAt || now.getTime() - order.closedAt.getTime() <= CONTACT_VISIBLE_HOURS * 3.6e6
  );
}

/**
 * What staff see: the customer view plus contact, internal note and lifecycle times. Past the
 * visibility window the phone is masked, the address is the street only and the note is hidden;
 * admins (support) see everything (`unmasked`).
 */
export const merchantOrderView = (
  o: MerchantOrderParts,
  opts: { now?: Date; unmasked?: boolean } = {},
) => {
  const base = orderView(o);
  if (opts.unmasked || contactVisible(o.order, opts.now)) {
    return staffFields(o, base, o.order.contact);
  }
  const a = o.order.address;
  return staffFields(
    o,
    {
      ...base,
      address: a ? { street: a.street, postcode: a.postcode, city: a.city } : null,
      note: null,
    },
    {
      name: o.order.contact.name,
      phone: o.order.contact.phone ? maskPhone(o.order.contact.phone) : '',
    },
  );
};

const staffFields = <T extends object>(
  o: MerchantOrderParts,
  base: T,
  contact: { name: string; phone: string },
) => ({
  ...base,
  contact,
  cancelNote: o.order.cancelNote,
  /** F38: messages from the customer that nobody here has read. */
  unreadMessages: o.unread.customer,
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

export const merchantOrderDetailView = (d: MerchantOrderDetail, now = new Date()) => ({
  ...merchantOrderView(d, { now }),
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
    method: r.method,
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

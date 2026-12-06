import type { MerchantOrderDetail } from '../services/order.service.js';
import type { OrderWithParts } from '../services/order-read.js';
import { orderView } from './checkout.view.js';

const iso = (d: Date | null | undefined) => d?.toISOString() ?? null;

/** What staff see: the customer view plus contact, internal note and lifecycle times. */
export const merchantOrderView = (o: OrderWithParts) => ({
  ...orderView(o),
  contact: o.order.contact,
  cancelNote: o.order.cancelNote,
  prepMinutes: o.order.prepMinutes,
  scheduled: o.order.scheduledFor !== null,
  releasedAt: iso(o.order.releasedAt),
  escalatedAt: iso(o.order.escalatedAt),
  closedAt: iso(o.order.closedAt),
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
});

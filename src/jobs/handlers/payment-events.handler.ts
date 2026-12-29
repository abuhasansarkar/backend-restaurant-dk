import type { Db } from '../../config/db.js';
import { ONLINE_PAYMENT_EVENTS } from '../../config/online-payments.js';
import type { PaymentProviders } from '../../integrations/payments/payment-provider.js';
import { ORDER_EVENTS } from '../../services/checkout.service.js';
import { autoRefund } from '../../services/online-payment.service.js';
import { CANCELLING_STATUSES } from '../../services/order-state.js';
import type { DomainEventJob } from '../queues.js';

export interface PaymentEventDeps {
  db: Db;
  /** F25: online payment providers (absent: nothing is refunded automatically). */
  payments?: PaymentProviders;
}

/**
 * F25: money of an online-paid order that will not be delivered goes back automatically: the
 * restaurant rejected or cancelled it, it expired unaccepted, the customer or support cancelled it,
 * or the payment landed after the window closed. Only that restaurant's charge is refunded.
 * A PSP failure throws, so the event is retried.
 */
export async function handlePaymentEvent(event: DomainEventJob, deps: PaymentEventDeps) {
  if (!deps.payments) return;
  const p = event.payload as { orderId?: unknown; status?: unknown };
  if (typeof p.orderId !== 'string') return;
  const refundable =
    event.eventType === ONLINE_PAYMENT_EVENTS.latePaid ||
    (event.eventType === ORDER_EVENTS.updated &&
      (CANCELLING_STATUSES as readonly unknown[]).includes(p.status));
  if (refundable) await autoRefund(deps.db, deps.payments, p.orderId);
}

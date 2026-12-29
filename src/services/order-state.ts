import type { MerchantPermission } from '../config/permissions.js';
import type { Fulfilment } from '../models/cart.js';
import type { OrderStatus } from '../models/orders.js';

/*
 * The order state machine (F14 §3), as data. Every change of `restaurant_orders.status` goes
 * through `order.service.transition`, which asks `allowedTransition` first.
 */

export type TransitionActor = 'staff' | 'customer' | 'system' | 'driver' | 'admin';

export interface TransitionRule {
  actor: TransitionActor;
  /** Staff transitions: the permission needed in the restaurant. */
  permission?: MerchantPermission;
  /** Only for this fulfilment. */
  fulfilment?: Fulfilment;
  reasonRequired?: boolean;
}

const STAFF_STATUS: TransitionRule = { actor: 'staff', permission: 'order.status.write' };
const STAFF_CANCEL: TransitionRule = {
  actor: 'staff',
  permission: 'order.cancel',
  reasonRequired: true,
};

export const TRANSITIONS: Partial<
  Record<OrderStatus, Partial<Record<OrderStatus, TransitionRule>>>
> = {
  placed: {
    accepted: { actor: 'staff', permission: 'order.accept' },
    rejected: { actor: 'staff', permission: 'order.reject', reasonRequired: true },
    cancelled_by_customer: { actor: 'customer' },
    expired: { actor: 'system' },
  },
  accepted: {
    preparing: STAFF_STATUS,
    ready: STAFF_STATUS,
    cancelled_by_restaurant: STAFF_CANCEL,
  },
  preparing: { ready: STAFF_STATUS, cancelled_by_restaurant: STAFF_CANCEL },
  ready: {
    picked_up: { actor: 'staff', permission: 'order.handover', fulfilment: 'pickup' },
    out_for_delivery: { actor: 'driver', fulfilment: 'delivery' }, // F16
  },
  out_for_delivery: {
    delivered: { actor: 'driver' },
    delivery_failed: { actor: 'driver', reasonRequired: true },
    // The driver was removed with the food on board (F15/F16): back to the restaurant's queue.
    ready: { actor: 'system', reasonRequired: true },
  },
  // After a failed delivery the restaurant retries (or closes it: closeFailedDelivery, F16).
  delivery_failed: { ready: { actor: 'staff', permission: 'delivery.resolve' } },
  picked_up: { completed: { actor: 'system' } },
  delivered: { completed: { actor: 'system' } },
};

/**
 * Finished: no further transitions. `delivery_failed` is not here: the restaurant still decides
 * (retry or close); a closed one has `closed_at` set and `transition` refuses it.
 */
export const TERMINAL_STATUSES: readonly OrderStatus[] = [
  'completed',
  'rejected',
  'cancelled_by_customer',
  'cancelled_by_restaurant',
  'cancelled_by_admin',
  'expired',
  'payment_expired', // F25
];

/** Ends that cancel an unpaid COD payment (F14 §3 → F17). */
export const CANCELLING_STATUSES: readonly OrderStatus[] = [
  'rejected',
  'cancelled_by_customer',
  'cancelled_by_restaurant',
  'cancelled_by_admin',
  'expired',
];

/** States reached on the way to `completed`, which follows at once (analytics end state). */
export const AUTO_COMPLETE: readonly OrderStatus[] = ['picked_up', 'delivered'];

/**
 * The rule for `from → to` by this actor, or null. Admins may cancel any unfinished order.
 */
export function allowedTransition(
  from: OrderStatus,
  to: OrderStatus,
  actor: TransitionActor,
  fulfilment: Fulfilment,
): TransitionRule | null {
  if (actor === 'admin') {
    // F25: an order waiting for its online payment is not an order yet (it expires by itself).
    return to === 'cancelled_by_admin' &&
      !TERMINAL_STATUSES.includes(from) &&
      from !== 'awaiting_payment'
      ? { actor: 'admin', reasonRequired: true }
      : null;
  }
  const rule = TRANSITIONS[from]?.[to];
  if (!rule || rule.actor !== actor) return null;
  if (rule.fulfilment && rule.fulfilment !== fulfilment) return null;
  return rule;
}

/** Targets the generic staff status endpoint may ask for. */
export const STAFF_STATUS_TARGETS = [
  'preparing',
  'ready',
  'picked_up',
  'cancelled_by_restaurant',
] as const satisfies readonly OrderStatus[];

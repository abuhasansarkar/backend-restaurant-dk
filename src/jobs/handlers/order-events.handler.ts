import type { RealtimeEmitter } from '../../realtime/emitter.js';
import { ROOMS } from '../../realtime/socket.js';
import { ORDER_EVENTS } from '../../services/checkout.service.js';
import { RESTAURANT_EVENTS } from '../../services/restaurant-profile.service.js';
import type { DomainEventJob } from '../queues.js';

export interface OrderEventDeps {
  /** null in processes without Redis pub/sub (tests of other handlers). */
  realtime: RealtimeEmitter | null;
}

export const ORDER_EVENT_TYPES = new Set<string>([
  ORDER_EVENTS.placed,
  ORDER_EVENTS.updated,
  ORDER_EVENTS.escalated,
  ORDER_EVENTS.released,
]);

/** Restaurant events that the order screens show live (F14 §5). */
export const LIVE_RESTAURANT_EVENTS = new Set<string>([
  RESTAURANT_EVENTS.paused,
  RESTAURANT_EVENTS.resumed,
]);

/** What a customer may see of an order event: no internal notes, no totals of others. */
export function customerPayload(p: Record<string, unknown>) {
  return {
    orderId: p.orderId,
    checkoutId: p.checkoutId,
    orderNumber: p.orderNumber,
    status: p.status,
    version: p.version,
    estimatedReadyAt: p.estimatedReadyAt,
    estimatedDeliveryAt: p.estimatedDeliveryAt,
    reason: p.reason,
  };
}

/**
 * Order events → sockets (restaurant room: everything; checkout room: status changes, customer
 * payload). Emitting twice is harmless (clients compare versions). Messages (the 3-minute
 * escalation SMS among them) come from the notification handler (F18).
 */
export function handleOrderEvent(event: DomainEventJob, deps: OrderEventDeps) {
  const p = event.payload;
  const restaurantId = typeof p.restaurantId === 'string' ? p.restaurantId : null;
  if (!restaurantId) return;

  if (deps.realtime) {
    deps.realtime.emit(ROOMS.restaurant(restaurantId), event.eventType, {
      ...p,
      eventId: event.outboxId,
    });
    if (event.eventType === ORDER_EVENTS.updated && typeof p.checkoutId === 'string') {
      deps.realtime.emit(ROOMS.checkout(p.checkoutId), ORDER_EVENTS.updated, {
        ...customerPayload(p),
        eventId: event.outboxId,
      });
    }
  }
}

/** restaurant.paused / resumed → the restaurant room (order screens show the banner). */
export function emitRestaurantEvent(event: DomainEventJob, realtime: RealtimeEmitter | null) {
  const restaurantId = event.payload.restaurantId;
  if (!realtime || typeof restaurantId !== 'string') return;
  realtime.emit(ROOMS.restaurant(restaurantId), event.eventType, {
    ...event.payload,
    eventId: event.outboxId,
  });
}

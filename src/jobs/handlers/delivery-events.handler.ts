import { DELIVERY_EVENTS } from '../../config/delivery.js';
import type { RealtimeEmitter } from '../../realtime/emitter.js';
import { ROOMS } from '../../realtime/socket.js';
import type { DomainEventJob } from '../queues.js';

export interface DeliveryEventDeps {
  realtime: RealtimeEmitter | null;
}

export const DELIVERY_EVENT_TYPES = new Set<string>(Object.values(DELIVERY_EVENTS));

/**
 * delivery.* → the driver's personal room (`user:{id}`, joined automatically by the driver app)
 * and the restaurant room (dispatch screen). A failed delivery is an alert on the restaurant
 * screen; customer messages come with F18. Emitting twice is harmless (clients compare versions).
 */
export function handleDeliveryEvent(event: DomainEventJob, deps: DeliveryEventDeps) {
  const p = event.payload;
  if (!deps.realtime) return;
  const payload = { ...p, eventId: event.outboxId };
  if (typeof p.driverUserId === 'string') {
    deps.realtime.emit(ROOMS.user(p.driverUserId), event.eventType, payload);
  }
  if (typeof p.restaurantId === 'string') {
    deps.realtime.emit(ROOMS.restaurant(p.restaurantId), event.eventType, payload);
  }
}

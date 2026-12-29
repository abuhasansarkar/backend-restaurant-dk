import { KITCHEN_CANCELLED_STATUSES, KITCHEN_EVENTS } from '../../config/kitchen.js';
import type { RealtimeEmitter } from '../../realtime/emitter.js';
import { ROOMS } from '../../realtime/socket.js';
import { ORDER_EVENTS } from '../../services/checkout.service.js';
import type { DomainEventJob } from '../queues.js';

/*
 * Kitchen display (F19): order and kitchen events → the `kitchen:{restaurantId}` room, with a
 * payload a kitchen may see (no contact data, no internal note, no amounts). Screens refetch the
 * queue on every (re)connect; events only tell them what changed. Emitting twice is harmless.
 */

export const KITCHEN_EVENT_TYPES = new Set<string>([
  ORDER_EVENTS.placed,
  ORDER_EVENTS.released,
  ORDER_EVENTS.updated,
  ORDER_EVENTS.changed,
  ...Object.values(KITCHEN_EVENTS),
]);

const COOKED = new Set(['accepted', 'preparing', 'ready']);
const str = (v: unknown) => (typeof v === 'string' ? v : null);

/** The socket event and payload for the kitchen room, or null when the kitchen does not care. */
export function kitchenEvent(
  eventType: string,
  p: Record<string, unknown>,
): { event: string; payload: Record<string, unknown> } | null {
  const ticket = () => ({
    orderId: p.orderId,
    orderNumber: p.orderNumber,
    status: p.status,
    previousStatus: p.previousStatus ?? null,
    version: p.version,
    fulfilment: p.fulfilment,
    scheduledFor: p.scheduledFor ?? null,
    estimatedReadyAt: p.estimatedReadyAt ?? null,
  });
  switch (eventType) {
    case ORDER_EVENTS.placed:
      // A scheduled order reaches the kitchen when it is released.
      return p.scheduledFor ? null : { event: 'order.placed', payload: ticket() };
    case ORDER_EVENTS.released:
      return { event: 'order.placed', payload: ticket() };
    case ORDER_EVENTS.updated: {
      const status = str(p.status);
      const previous = str(p.previousStatus);
      if (status === 'accepted' && previous === 'placed') {
        // MVP printing is client-side: the screen (or cashier PC) prints this ticket.
        return { event: 'order.accepted', payload: { ...ticket(), autoPrint: true } };
      }
      if (
        status &&
        (KITCHEN_CANCELLED_STATUSES as readonly string[]).includes(status) &&
        previous &&
        COOKED.has(previous)
      ) {
        return {
          event: 'order.cancelled',
          payload: { ...ticket(), reason: p.reason ?? null, ackRequired: true },
        };
      }
      return { event: 'order.updated', payload: ticket() };
    }
    // F34: lines were removed or replaced; the screen loads the ticket again.
    case ORDER_EVENTS.changed:
      return { event: 'order.updated', payload: { ...ticket(), changed: true } };
    case KITCHEN_EVENTS.itemDone:
    case KITCHEN_EVENTS.itemUndone:
      return {
        event: eventType,
        payload: {
          orderId: p.orderId,
          orderNumber: p.orderNumber,
          itemId: p.itemId,
          doneAt: p.doneAt ?? null,
        },
      };
    case KITCHEN_EVENTS.acknowledged:
      return { event: eventType, payload: { orderId: p.orderId, orderNumber: p.orderNumber } };
    default:
      return null;
  }
}

export function emitKitchenEvent(event: DomainEventJob, realtime: RealtimeEmitter | null) {
  const restaurantId = str(event.payload.restaurantId);
  if (!realtime || !restaurantId || !KITCHEN_EVENT_TYPES.has(event.eventType)) return;
  const out = kitchenEvent(event.eventType, event.payload);
  if (!out) return;
  realtime.emit(ROOMS.kitchen(restaurantId), out.event, {
    ...out.payload,
    eventId: event.outboxId,
  });
}

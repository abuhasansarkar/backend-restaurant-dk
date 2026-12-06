import { and, eq, isNotNull, or } from 'drizzle-orm';
import type { Db } from '../../config/db.js';
import { logger } from '../../config/logger.js';
import { ACK_ESCALATION_MINUTES } from '../../config/orders.js';
import type { SmsProvider } from '../../integrations/sms/sms-provider.js';
import {
  membershipRestaurantRoles,
  merchantMemberships,
  restaurants,
} from '../../models/merchants.js';
import { users } from '../../models/users.js';
import type { RealtimeEmitter } from '../../realtime/emitter.js';
import { ROOMS } from '../../realtime/socket.js';
import { ORDER_EVENTS } from '../../services/checkout.service.js';
import { RESTAURANT_EVENTS } from '../../services/restaurant-profile.service.js';
import type { DomainEventJob } from '../queues.js';

export interface OrderEventDeps {
  db: Db;
  sms: SmsProvider;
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

/** Owners of the merchant and managers of the restaurant, with a verified phone. */
export async function escalationRecipients(db: Db, restaurantId: string): Promise<string[]> {
  const [restaurant] = await db
    .select({ merchantId: restaurants.merchantId })
    .from(restaurants)
    .where(eq(restaurants.id, restaurantId))
    .limit(1);
  if (!restaurant) return [];
  const rows = await db
    .selectDistinct({ phone: users.phoneE164 })
    .from(merchantMemberships)
    .innerJoin(users, eq(users.id, merchantMemberships.userId))
    .leftJoin(
      membershipRestaurantRoles,
      and(
        eq(membershipRestaurantRoles.membershipId, merchantMemberships.id),
        eq(membershipRestaurantRoles.restaurantId, restaurantId),
        eq(membershipRestaurantRoles.role, 'manager'),
      ),
    )
    .where(
      and(
        eq(merchantMemberships.merchantId, restaurant.merchantId),
        eq(merchantMemberships.status, 'active'),
        eq(users.status, 'active'),
        isNotNull(users.phoneVerifiedAt),
        or(eq(merchantMemberships.isOwner, true), isNotNull(membershipRestaurantRoles.role)),
      ),
    );
  return rows.map((r) => r.phone).filter((p): p is string => !!p);
}

/**
 * Order events → sockets (restaurant room: everything; checkout room: status changes, customer
 * payload) and the 3-minute escalation SMS. Emitting twice is harmless (clients compare
 * versions); an SMS may in rare retries arrive twice, which beats not arriving.
 */
export async function handleOrderEvent(event: DomainEventJob, deps: OrderEventDeps) {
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

  if (event.eventType === ORDER_EVENTS.escalated) {
    const [restaurant] = await deps.db
      .select({ name: restaurants.name })
      .from(restaurants)
      .where(eq(restaurants.id, restaurantId))
      .limit(1);
    const text = `Restaurant DK: Ordre ${String(p.orderNumber)} hos ${restaurant?.name ?? 'restauranten'} er ikke accepteret efter ${ACK_ESCALATION_MINUTES} min. Åbn ordreskærmen nu.`;
    const phones = await escalationRecipients(deps.db, restaurantId);
    if (phones.length === 0) {
      logger.warn({ restaurantId, orderId: p.orderId }, 'Escalation: nobody with a verified phone');
    }
    for (const to of phones) await deps.sms.send({ to, text });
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

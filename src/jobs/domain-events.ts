import {
  AUTH_EMAIL_EVENT_TYPES,
  handleAuthEmailEvent,
  type AuthEmailDeps,
} from './handlers/auth-emails.handler.js';
import {
  handleMerchantEvent,
  MERCHANT_EVENT_TYPES,
  type MerchantEventDeps,
} from './handlers/merchant-events.handler.js';
import {
  handleMediaEvent,
  MEDIA_EVENT_TYPES,
  type MediaEventDeps,
} from './handlers/media-events.handler.js';
import {
  handleMenuEvent,
  MENU_EVENT_TYPES,
  type MenuEventDeps,
} from './handlers/menu-events.handler.js';
import {
  handleRestaurantEvent,
  RESTAURANT_EVENT_TYPES,
  type RestaurantEventDeps,
} from './handlers/restaurant-events.handler.js';
import {
  emitRestaurantEvent,
  handleOrderEvent,
  LIVE_RESTAURANT_EVENTS,
  ORDER_EVENT_TYPES,
  type OrderEventDeps,
} from './handlers/order-events.handler.js';
import {
  handleStaffEvent,
  STAFF_EVENT_TYPES,
  type StaffEventDeps,
} from './handlers/staff-events.handler.js';
import {
  DELIVERY_EVENT_TYPES,
  handleDeliveryEvent,
  type DeliveryEventDeps,
} from './handlers/delivery-events.handler.js';
import {
  handleNotificationEvent,
  type NotificationEventDeps,
} from './handlers/notification-events.handler.js';
import { emitKitchenEvent } from './handlers/kitchen-events.handler.js';
import {
  ADMIN_EVENT_TYPES,
  handleAdminEvent,
  type AdminEventDeps,
} from './handlers/admin-events.handler.js';
import { handlePosEvent } from './handlers/pos-events.handler.js';
import { handlePaymentEvent, type PaymentEventDeps } from './handlers/payment-events.handler.js';
import {
  handlePrivacyEvent,
  PRIVACY_EVENT_TYPES,
  type PrivacyEventDeps,
} from './handlers/privacy-events.handler.js';
import type { DomainEventJob } from './queues.js';

export type DomainEventDeps = AuthEmailDeps &
  AdminEventDeps &
  MerchantEventDeps &
  RestaurantEventDeps &
  MediaEventDeps &
  MenuEventDeps &
  OrderEventDeps &
  StaffEventDeps &
  DeliveryEventDeps &
  NotificationEventDeps &
  PrivacyEventDeps &
  PaymentEventDeps;

/** Routes each domain event to its handlers. Handlers must be idempotent (at-least-once delivery). */
export async function handleDomainEvent(
  event: DomainEventJob,
  deps: DomainEventDeps,
): Promise<void> {
  if (LIVE_RESTAURANT_EVENTS.has(event.eventType)) emitRestaurantEvent(event, deps.realtime);
  // F19: the kitchen display's room, next to the event's own handler.
  emitKitchenEvent(event, deps.realtime);
  if (AUTH_EMAIL_EVENT_TYPES.has(event.eventType)) {
    await handleAuthEmailEvent(event, deps);
  } else if (MERCHANT_EVENT_TYPES.has(event.eventType)) {
    await handleMerchantEvent(event, deps);
  } else if (RESTAURANT_EVENT_TYPES.has(event.eventType)) {
    await handleRestaurantEvent(event, deps);
  } else if (MEDIA_EVENT_TYPES.has(event.eventType)) {
    await handleMediaEvent(event, deps);
  } else if (MENU_EVENT_TYPES.has(event.eventType)) {
    await handleMenuEvent(event, deps);
  } else if (ORDER_EVENT_TYPES.has(event.eventType)) {
    handleOrderEvent(event, deps);
  } else if (STAFF_EVENT_TYPES.has(event.eventType)) {
    await handleStaffEvent(event, deps);
  } else if (DELIVERY_EVENT_TYPES.has(event.eventType)) {
    handleDeliveryEvent(event, deps);
  } else if (PRIVACY_EVENT_TYPES.has(event.eventType)) {
    await handlePrivacyEvent(event, deps);
  } else if (ADMIN_EVENT_TYPES.has(event.eventType)) {
    await handleAdminEvent(event, deps);
  }
  // F18: customer, staff and driver messages, next to the event's own handler.
  await handleNotificationEvent(event, deps);
  // F24: terminal payments are matched to imported terminal transactions.
  await handlePosEvent(event, deps);
  // F25: online-paid orders that end without delivery are refunded through the PSP.
  await handlePaymentEvent(event, deps);
}

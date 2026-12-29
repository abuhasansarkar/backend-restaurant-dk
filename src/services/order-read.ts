import { and, asc, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import { restaurants } from '../models/merchants.js';
import { orderMessages, type MessageSender } from '../models/messages.js';
import {
  orderChanges,
  orderItemModifiers,
  orderItems,
  orderStatusHistory,
  payments,
  restaurantOrders,
  type OrderChange,
  type OrderItem,
  type OrderItemModifier,
  type Payment,
  type RestaurantOrder,
} from '../models/orders.js';
import type { DbOrTx } from '../repositories/users.repository.js';

export interface OrderWithParts {
  order: RestaurantOrder;
  slug: string | null;
  payment: Payment | null;
  items: { item: OrderItem; modifiers: OrderItemModifier[] }[];
  /** F34: what the restaurant removed or replaced, oldest first. */
  changes: OrderChange[];
  /** F38: unread chat messages, by who wrote them. */
  unread: Record<MessageSender, number>;
}

export type StatusHistoryRow = typeof orderStatusHistory.$inferSelect;

/** Payments, items, modifiers, changes and unread messages for these orders (five queries, whatever the count). */
export async function loadOrderParts(
  db: DbOrTx,
  orders: { order: RestaurantOrder; slug: string | null }[],
): Promise<OrderWithParts[]> {
  const ids = orders.map((o) => o.order.id);
  if (ids.length === 0) return [];
  const pays = await db.select().from(payments).where(inArray(payments.restaurantOrderId, ids));
  const items = await db
    .select()
    .from(orderItems)
    .where(inArray(orderItems.restaurantOrderId, ids))
    .orderBy(asc(orderItems.sort));
  const mods = items.length
    ? await db
        .select()
        .from(orderItemModifiers)
        .where(
          inArray(
            orderItemModifiers.orderItemId,
            items.map((i) => i.id),
          ),
        )
    : [];
  const changes = await db
    .select()
    .from(orderChanges)
    .where(inArray(orderChanges.restaurantOrderId, ids))
    .orderBy(asc(orderChanges.createdAt), asc(orderChanges.id));
  const unread = await db
    .select({
      orderId: orderMessages.restaurantOrderId,
      sender: orderMessages.sender,
      n: sql<number>`count(*)::int`,
    })
    .from(orderMessages)
    .where(and(inArray(orderMessages.restaurantOrderId, ids), isNull(orderMessages.readAt)))
    .groupBy(orderMessages.restaurantOrderId, orderMessages.sender);
  const unreadFrom = (orderId: string, sender: MessageSender) =>
    unread.find((u) => u.orderId === orderId && u.sender === sender)?.n ?? 0;
  return orders.map(({ order, slug }) => ({
    order,
    slug,
    payment: pays.find((p) => p.restaurantOrderId === order.id) ?? null,
    items: items
      .filter((i) => i.restaurantOrderId === order.id)
      .map((item) => ({ item, modifiers: mods.filter((m) => m.orderItemId === item.id) })),
    changes: changes.filter((c) => c.restaurantOrderId === order.id),
    unread: {
      customer: unreadFrom(order.id, 'customer'),
      restaurant: unreadFrom(order.id, 'restaurant'),
    },
  }));
}

/** Orders by a condition, with the restaurant slug. */
export async function selectOrdersWithSlug(db: DbOrTx, where: SQL | undefined) {
  return db
    .select({ order: restaurantOrders, slug: restaurants.slug })
    .from(restaurantOrders)
    .leftJoin(restaurants, eq(restaurants.id, restaurantOrders.restaurantId))
    .where(where);
}

export async function statusHistory(db: DbOrTx, orderId: string): Promise<StatusHistoryRow[]> {
  return db
    .select()
    .from(orderStatusHistory)
    .where(eq(orderStatusHistory.restaurantOrderId, orderId))
    .orderBy(asc(orderStatusHistory.createdAt), asc(orderStatusHistory.id));
}

/** Outbox payload of an order event. `note` is internal and stripped for customers. */
export function orderEventPayload(
  order: RestaurantOrder,
  previousStatus: RestaurantOrder['status'] | null,
) {
  return {
    orderId: order.id,
    checkoutId: order.checkoutId,
    restaurantId: order.restaurantId,
    orderNumber: order.orderNumber,
    status: order.status,
    previousStatus,
    version: order.version,
    fulfilment: order.fulfilment,
    scheduledFor: order.scheduledFor?.toISOString() ?? null,
    estimatedReadyAt: order.estimatedReadyAt?.toISOString() ?? null,
    estimatedDeliveryAt: order.estimatedDeliveryAt?.toISOString() ?? null,
    reason: order.cancelReason,
    note: order.cancelNote,
    totalOre: order.totalOre,
  };
}

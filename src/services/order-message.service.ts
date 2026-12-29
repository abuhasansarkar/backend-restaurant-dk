import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import type { Db } from '../config/db.js';
import {
  ORDER_CHAT_OPEN_HOURS,
  ORDER_MESSAGE_EVENTS,
  ORDER_MESSAGES_SHOWN,
} from '../config/messages.js';
import { orderMessages, type MessageSender, type OrderMessage } from '../models/messages.js';
import {
  checkouts,
  HIDDEN_ORDER_STATUSES,
  restaurantOrders,
  visibleToRestaurant,
  type RestaurantOrder,
} from '../models/orders.js';
import type { DbOrTx } from '../repositories/users.repository.js';
import { AppError, Errors } from '../utils/errors.js';
import type { CheckoutActor } from './checkout.service.js';
import { enqueueEvent } from './outbox.service.js';

/*
 * F38: messages between the customer (or guest) and the restaurant about one order. Written ones
 * are never edited. Both can write until 24 h after the order ended; the restaurant can read them
 * as long as it sees the customer's contact data (D15), the customer longer.
 */

export const OrderMessageErrors = {
  closed: () =>
    new AppError('ORDER_CHAT_CLOSED', 409, 'This order ended more than 24 hours ago', {
      hours: ORDER_CHAT_OPEN_HOURS,
    }),
};

export interface Conversation {
  open: boolean;
  /** When it closes; null while the order is in progress. */
  closesAt: Date | null;
  messages: OrderMessage[];
}

export const chatClosesAt = (order: Pick<RestaurantOrder, 'closedAt'>) =>
  order.closedAt ? new Date(order.closedAt.getTime() + ORDER_CHAT_OPEN_HOURS * 3.6e6) : null;

export function createOrderMessageService({ db }: { db: Db }) {
  async function customerOrder(tx: DbOrTx, actor: CheckoutActor | null, orderId: string) {
    if (!actor) throw Errors.unauthorized();
    const [row] = await tx
      .select({ order: restaurantOrders, checkout: checkouts })
      .from(restaurantOrders)
      .innerJoin(checkouts, eq(checkouts.id, restaurantOrders.checkoutId))
      .where(eq(restaurantOrders.id, orderId))
      .limit(1);
    const mine =
      row &&
      (actor.kind === 'customer'
        ? row.checkout.customerId === actor.userId
        : row.checkout.customerId === null && row.checkout.contactPhone === actor.phone);
    // An order that was never paid never reached the restaurant.
    if (!mine || (HIDDEN_ORDER_STATUSES as readonly string[]).includes(row.order.status)) {
      throw Errors.notFound('Order');
    }
    return row.order;
  }

  async function staffOrder(tx: DbOrTx, restaurantId: string, orderId: string) {
    const [order] = await tx
      .select()
      .from(restaurantOrders)
      .where(
        and(
          eq(restaurantOrders.id, orderId),
          eq(restaurantOrders.restaurantId, restaurantId),
          visibleToRestaurant(),
        ),
      )
      .limit(1);
    if (!order) throw Errors.notFound('Order');
    return order;
  }

  /** The conversation as `reader` sees it; the other side's messages become read. */
  async function conversation(
    tx: DbOrTx,
    order: RestaurantOrder,
    reader: MessageSender,
    now: Date,
  ): Promise<Conversation> {
    const closesAt = chatClosesAt(order);
    const open = !closesAt || now < closesAt;
    if (reader === 'restaurant' && !open) return { open, closesAt, messages: [] };
    const other: MessageSender = reader === 'customer' ? 'restaurant' : 'customer';
    await tx
      .update(orderMessages)
      .set({ readAt: now })
      .where(
        and(
          eq(orderMessages.restaurantOrderId, order.id),
          eq(orderMessages.sender, other),
          isNull(orderMessages.readAt),
        ),
      );
    const rows = await tx
      .select()
      .from(orderMessages)
      .where(eq(orderMessages.restaurantOrderId, order.id))
      .orderBy(desc(orderMessages.createdAt), desc(orderMessages.id))
      .limit(ORDER_MESSAGES_SHOWN);
    return { open, closesAt, messages: rows.reverse() };
  }

  async function send(
    tx: DbOrTx,
    order: RestaurantOrder,
    from: { sender: MessageSender; userId: string | null },
    text: string,
    now: Date,
  ) {
    const closesAt = chatClosesAt(order);
    if (closesAt && now >= closesAt) throw OrderMessageErrors.closed();
    // Only the first unread message may cost an SMS (F18).
    const [unread] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(orderMessages)
      .where(
        and(
          eq(orderMessages.restaurantOrderId, order.id),
          eq(orderMessages.sender, from.sender),
          isNull(orderMessages.readAt),
        ),
      );
    const [row] = await tx
      .insert(orderMessages)
      .values({
        restaurantOrderId: order.id,
        restaurantId: order.restaurantId,
        sender: from.sender,
        senderUserId: from.userId,
        text,
        createdAt: now,
      })
      .returning();
    await enqueueEvent(tx, {
      aggregate: 'restaurant_order',
      aggregateId: order.id,
      eventType: ORDER_MESSAGE_EVENTS.created,
      payload: {
        messageId: row!.id,
        orderId: order.id,
        checkoutId: order.checkoutId,
        restaurantId: order.restaurantId,
        orderNumber: order.orderNumber,
        sender: from.sender,
        firstUnread: (unread?.n ?? 0) === 0,
      },
    });
  }

  return {
    async listForCustomer(actor: CheckoutActor | null, orderId: string, now = new Date()) {
      const order = await customerOrder(db, actor, orderId);
      return conversation(db, order, 'customer', now);
    },

    async sendAsCustomer(
      actor: CheckoutActor | null,
      orderId: string,
      text: string,
      now = new Date(),
    ) {
      return db.transaction(async (tx) => {
        const order = await customerOrder(tx, actor, orderId);
        const userId = actor!.kind === 'customer' ? actor!.userId : null;
        await send(tx, order, { sender: 'customer', userId }, text, now);
        return conversation(tx, order, 'customer', now);
      });
    },

    async listForStaff(restaurantId: string, orderId: string, now = new Date()) {
      return conversation(db, await staffOrder(db, restaurantId, orderId), 'restaurant', now);
    },

    async sendAsStaff(
      restaurantId: string,
      userId: string,
      orderId: string,
      text: string,
      now = new Date(),
    ) {
      return db.transaction(async (tx) => {
        const order = await staffOrder(tx, restaurantId, orderId);
        await send(tx, order, { sender: 'restaurant', userId }, text, now);
        return conversation(tx, order, 'restaurant', now);
      });
    },
  };
}

export type OrderMessageService = ReturnType<typeof createOrderMessageService>;

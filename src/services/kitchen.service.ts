import { and, eq, gte, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import type { Db } from '../config/db.js';
import {
  CANCELLED_VISIBLE_HOURS,
  KITCHEN_ACTIVE_STATUSES,
  KITCHEN_CANCELLED_STATUSES,
  KITCHEN_COOKING_STATUSES,
  KITCHEN_EVENTS,
  QUEUE_LIMIT,
  READY_VISIBLE_MINUTES,
  WARN_RATIO,
} from '../config/kitchen.js';
import {
  orderItemProgress,
  orderItems,
  restaurantOrders,
  type OrderItemProgress,
  type RestaurantOrder,
  visibleToRestaurant,
} from '../models/orders.js';
import type { DbOrTx } from '../repositories/users.repository.js';
import { AppError, Errors } from '../utils/errors.js';
import type { AcceptOrderBody } from '../validators/order.validators.js';
import type { KitchenStatusBody } from '../validators/kitchen.validators.js';
import type { OrderService, StaffContext } from './order.service.js';
import { loadOrderParts, type OrderWithParts } from './order-read.js';
import { enqueueEvent } from './outbox.service.js';

/*
 * Kitchen display (F19). The queue is what the kitchen works on now: released orders that are
 * placed, accepted or preparing; ready ones for 10 more minutes; and orders cancelled after
 * acceptance until a screen acknowledges them. Tickets carry no customer contact data.
 */

export const KitchenErrors = {
  notCooking: (status: string) =>
    new AppError(
      'KITCHEN_ORDER_NOT_ACTIVE',
      409,
      'Lines can only be ticked while the order is accepted or preparing',
      { status },
    ),
  notCancelled: (status: string) =>
    new AppError(
      'KITCHEN_NOT_CANCELLED',
      409,
      'Only an accepted order that was cancelled needs acknowledging',
      { status },
    ),
};

const MIN = 60_000;

/** When the food should be ready: the promise on acceptance, else the scheduled time, else
 *  release + the prep time quoted at checkout. */
export function dueAtOf(o: RestaurantOrder): Date | null {
  if (o.status === 'ready' || o.status === 'picked_up') return o.readyAt ?? o.estimatedReadyAt;
  if (o.estimatedReadyAt) return o.estimatedReadyAt;
  if (o.scheduledFor) return o.scheduledFor;
  const start = o.releasedAt ?? o.createdAt;
  return new Date(start.getTime() + o.prepMinutes * MIN);
}

/** Amber from here: 80 % of the way from the start of cooking (or release) to the due time. */
export function warnAtOf(o: RestaurantOrder, due: Date | null): Date | null {
  if (!due) return null;
  const start = o.acceptedAt ?? o.releasedAt ?? o.createdAt;
  const span = due.getTime() - start.getTime();
  if (span <= 0) return due;
  return new Date(start.getTime() + Math.round(span * WARN_RATIO));
}

/** Cancelled after the kitchen had it, and no screen has acknowledged that yet. */
export function needsAcknowledgement(o: RestaurantOrder) {
  return (
    (KITCHEN_CANCELLED_STATUSES as readonly string[]).includes(o.status) &&
    o.acceptedAt !== null &&
    o.kitchenAckAt === null
  );
}

export interface KitchenTicket {
  parts: OrderWithParts;
  progress: OrderItemProgress[];
  dueAt: Date | null;
  warnAt: Date | null;
  ackRequired: boolean;
}

async function ticketsFor(db: DbOrTx, orders: RestaurantOrder[]): Promise<KitchenTicket[]> {
  const parts = await loadOrderParts(
    db,
    orders.map((order) => ({ order, slug: null })),
  );
  const progress = orders.length
    ? await db
        .select()
        .from(orderItemProgress)
        .where(
          inArray(
            orderItemProgress.restaurantOrderId,
            orders.map((o) => o.id),
          ),
        )
    : [];
  return parts.map((p) => {
    const dueAt = dueAtOf(p.order);
    return {
      parts: p,
      progress: progress.filter((x) => x.restaurantOrderId === p.order.id),
      dueAt,
      warnAt: warnAtOf(p.order, dueAt),
      ackRequired: needsAcknowledgement(p.order),
    };
  });
}

/** Cancelled tickets first (they need a tap), then by due time, oldest first. */
export function sortTickets<
  T extends { dueAt: Date | null; ackRequired: boolean; parts: OrderWithParts },
>(tickets: T[]): T[] {
  const time = (d: Date | null) => (d ? d.getTime() : Number.MAX_SAFE_INTEGER);
  return [...tickets].sort(
    (a, b) =>
      Number(b.ackRequired) - Number(a.ackRequired) ||
      time(a.dueAt) - time(b.dueAt) ||
      a.parts.order.createdAt.getTime() - b.parts.order.createdAt.getTime(),
  );
}

export function createKitchenService({ db, orders }: { db: Db; orders: OrderService }) {
  async function ticket(restaurantId: string, orderId: string) {
    const [order] = await db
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
    const [t] = await ticketsFor(db, [order]);
    return t!;
  }

  /** The order (and the line) of this restaurant, locked; the order must be cooking. */
  async function cookingLine(tx: DbOrTx, ctx: StaffContext, orderId: string, itemId: string) {
    const [order] = await tx
      .select()
      .from(restaurantOrders)
      .where(
        and(
          eq(restaurantOrders.id, orderId),
          eq(restaurantOrders.restaurantId, ctx.restaurantId),
          visibleToRestaurant(),
        ),
      )
      .limit(1)
      .for('update');
    if (!order) throw Errors.notFound('Order');
    const [item] = await tx
      .select({ id: orderItems.id })
      .from(orderItems)
      .where(and(eq(orderItems.id, itemId), eq(orderItems.restaurantOrderId, order.id)))
      .limit(1);
    if (!item) throw Errors.notFound('Order line');
    if (!(KITCHEN_COOKING_STATUSES as readonly string[]).includes(order.status)) {
      throw KitchenErrors.notCooking(order.status);
    }
    return order;
  }

  const itemEvent = (order: RestaurantOrder, itemId: string, done: boolean, at: Date | null) => ({
    aggregate: 'restaurant_order',
    aggregateId: order.id,
    eventType: done ? KITCHEN_EVENTS.itemDone : KITCHEN_EVENTS.itemUndone,
    payload: {
      orderId: order.id,
      restaurantId: order.restaurantId,
      orderNumber: order.orderNumber,
      itemId,
      doneAt: at?.toISOString() ?? null,
    },
  });

  return {
    async queue(restaurantId: string, now = new Date()) {
      const readySince = new Date(now.getTime() - READY_VISIBLE_MINUTES * MIN);
      const cancelledSince = new Date(now.getTime() - CANCELLED_VISIBLE_HOURS * 60 * MIN);
      const rows = await db
        .select()
        .from(restaurantOrders)
        .where(
          and(
            eq(restaurantOrders.restaurantId, restaurantId),
            or(
              // Scheduled orders appear once released (alarm time, F14).
              and(
                inArray(restaurantOrders.status, [...KITCHEN_ACTIVE_STATUSES]),
                isNotNull(restaurantOrders.releasedAt),
              ),
              and(eq(restaurantOrders.status, 'ready'), gte(restaurantOrders.readyAt, readySince)),
              and(
                inArray(restaurantOrders.status, [...KITCHEN_CANCELLED_STATUSES]),
                isNotNull(restaurantOrders.acceptedAt),
                isNull(restaurantOrders.kitchenAckAt),
                gte(restaurantOrders.closedAt, cancelledSince),
              ),
            ),
          ),
        )
        .orderBy(sql`${restaurantOrders.createdAt} asc`)
        .limit(QUEUE_LIMIT);
      return sortTickets(await ticketsFor(db, rows));
    },

    ticket,

    async accept(ctx: StaffContext, orderId: string, body: AcceptOrderBody) {
      await orders.accept(ctx, orderId, body);
      return ticket(ctx.restaurantId, orderId);
    },

    async setStatus(ctx: StaffContext, orderId: string, body: KitchenStatusBody) {
      await orders.setStatus(ctx, orderId, { to: body.to, version: body.version, note: null });
      return ticket(ctx.restaurantId, orderId);
    },

    /** Ticks a line off (again: nothing changes, the first time stays). */
    async itemDone(ctx: StaffContext, orderId: string, itemId: string, now = new Date()) {
      await db.transaction(async (tx) => {
        const order = await cookingLine(tx, ctx, orderId, itemId);
        const inserted = await tx
          .insert(orderItemProgress)
          .values({
            orderItemId: itemId,
            restaurantOrderId: order.id,
            doneAt: now,
            doneBy: ctx.userId,
          })
          .onConflictDoNothing()
          .returning();
        if (inserted.length) await enqueueEvent(tx, itemEvent(order, itemId, true, now));
      });
      return ticket(ctx.restaurantId, orderId);
    },

    async itemUndone(ctx: StaffContext, orderId: string, itemId: string) {
      await db.transaction(async (tx) => {
        const order = await cookingLine(tx, ctx, orderId, itemId);
        const removed = await tx
          .delete(orderItemProgress)
          .where(eq(orderItemProgress.orderItemId, itemId))
          .returning();
        if (removed.length) await enqueueEvent(tx, itemEvent(order, itemId, false, null));
      });
      return ticket(ctx.restaurantId, orderId);
    },

    /** A screen saw the cancellation: the red ticket leaves every screen. Repeating is fine. */
    async acknowledge(ctx: StaffContext, orderId: string, now = new Date()) {
      await db.transaction(async (tx) => {
        const [order] = await tx
          .select()
          .from(restaurantOrders)
          .where(
            and(
              eq(restaurantOrders.id, orderId),
              eq(restaurantOrders.restaurantId, ctx.restaurantId),
              visibleToRestaurant(),
            ),
          )
          .limit(1)
          .for('update');
        if (!order) throw Errors.notFound('Order');
        const cancelledAfterAccept =
          (KITCHEN_CANCELLED_STATUSES as readonly string[]).includes(order.status) &&
          order.acceptedAt !== null;
        if (!cancelledAfterAccept) throw KitchenErrors.notCancelled(order.status);
        if (order.kitchenAckAt) return;
        await tx
          .update(restaurantOrders)
          .set({ kitchenAckAt: now })
          .where(eq(restaurantOrders.id, order.id));
        await enqueueEvent(tx, {
          aggregate: 'restaurant_order',
          aggregateId: order.id,
          eventType: KITCHEN_EVENTS.acknowledged,
          payload: {
            orderId: order.id,
            restaurantId: order.restaurantId,
            orderNumber: order.orderNumber,
            acknowledgedBy: ctx.userId,
          },
        });
      });
      return ticket(ctx.restaurantId, orderId);
    },
  };
}

export type KitchenService = ReturnType<typeof createKitchenService>;

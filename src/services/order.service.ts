import { COUPON_RELEASE_STATUSES } from '../config/coupons.js';
import { releaseCouponUse } from './coupon.service.js';
import { stampOrder } from './loyalty.service.js';
import { getSetting, loadSettings } from './settings.service.js';
import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import type { Db } from '../config/db.js';
import {
  ACTIVE_ORDERS_LIMIT,
  ORDER_HISTORY_PAGE_SIZE,
  SCHEDULED_ALARM_LEAD_MINUTES,
} from '../config/orders.js';
import { ACTIVE_ASSIGNMENT_STATUSES, DELIVERY_EVENTS } from '../config/delivery.js';
import {
  deliveryAssignments,
  deliveryStatusHistory,
  paymentTransactions,
  refunds,
  type PaymentTransaction,
  type Refund,
} from '../models/delivery.js';
import { restaurants } from '../models/merchants.js';
import {
  checkouts,
  OPEN_ORDER_STATUSES,
  orderStatusHistory,
  payments,
  restaurantOrders,
  type OrderStatus,
  type RestaurantOrder,
  visibleToRestaurant,
} from '../models/orders.js';
import { deliveryZones } from '../models/zones.js';
import type { DbOrTx } from '../repositories/users.repository.js';
import { AppError, Errors } from '../utils/errors.js';
import { distanceMeters } from '../utils/geo.js';
import { likePattern, phoneOf } from '../utils/search.js';
import type {
  AcceptOrderBody,
  AdminCancelBody,
  MerchantOrdersQuery,
  OrderStatusBody,
  RejectOrderBody,
} from '../validators/order.validators.js';
import { recordAudit, type AuditContext } from './audit.service.js';
import { ORDER_EVENTS, type CheckoutActor } from './checkout.service.js';
import { activeDeliveries, type DeliverySummary } from './delivery-read.js';
import { enqueueEvent } from './outbox.service.js';
import {
  loadOrderParts,
  orderEventPayload,
  statusHistory,
  type OrderWithParts,
  type StatusHistoryRow,
} from './order-read.js';
import {
  allowedTransition,
  AUTO_COMPLETE,
  CANCELLING_STATUSES,
  TERMINAL_STATUSES,
  type TransitionActor,
  type TransitionRule,
} from './order-state.js';

/*
 * Order lifecycle (F14). Every status change: one UPDATE guarded by version and current status
 * (optimistic lock), a status-history row, payment effects and an outbox `order.updated` event,
 * all in one transaction.
 */

export const OrderErrors = {
  notFound: () => Errors.notFound('Order'),
  stateConflict: (current: { status: OrderStatus; version: number }) =>
    new AppError(
      'ORDER_STATE_CONFLICT',
      409,
      'The order changed in the meantime; reload it and try again',
      { current },
    ),
  notAllowed: (from: OrderStatus, to: OrderStatus) =>
    new AppError('ORDER_TRANSITION_NOT_ALLOWED', 409, `An order cannot go from ${from} to ${to}`, {
      from,
      to,
    }),
  idCheckRequired: (minAge: number) =>
    new AppError(
      'ID_CHECK_REQUIRED',
      422,
      `Check that the customer is at least ${minAge} and confirm it`,
      { minAge },
    ),
  reasonRequired: () => new AppError('REASON_REQUIRED', 400, 'A reason is required'),
  forbidden: (permission: string) =>
    new AppError('FORBIDDEN', 403, 'Your role does not allow this action', { permission }),
};

export interface OrderActor {
  kind: TransitionActor;
  userId: string | null;
  /** For the history row: owner, manager, customer, guest, system, admin_super, … */
  role: string;
}

export const SYSTEM_ORDER_ACTOR: OrderActor = { kind: 'system', userId: null, role: 'system' };

/** Travel time to the customer (with the zone's extra minutes), as the checkout ETA counts it. */
async function travelMinutes(tx: DbOrTx, order: RestaurantOrder) {
  if (order.fulfilment !== 'delivery' || !order.addressPoint) return 0;
  const [row] = await tx
    .select({ location: restaurants.location, extra: deliveryZones.extraMinutes })
    .from(restaurants)
    .leftJoin(deliveryZones, eq(deliveryZones.id, sql`${order.zoneId}::uuid`))
    .where(eq(restaurants.id, order.restaurantId))
    .limit(1);
  const distance = row?.location ? distanceMeters(row.location, order.addressPoint) : 0;
  const speed = await getSetting(tx, 'discovery.delivery_speed_kmh');
  return Math.ceil(distance / ((speed * 1000) / 60)) + (row?.extra ?? 0);
}

/**
 * Moves an order to `to`. Throws ORDER_TRANSITION_NOT_ALLOWED for a move the table forbids,
 * ORDER_STATE_CONFLICT when `version` is stale or someone else changed it first.
 * `picked_up` and `delivered` continue to `completed` in the same step.
 */
export async function transition(
  tx: DbOrTx,
  order: RestaurantOrder,
  to: OrderStatus,
  actor: OrderActor,
  opts: {
    version?: number;
    reason?: string | null;
    note?: string | null;
    set?: Partial<typeof restaurantOrders.$inferInsert>;
    /** Kept in the history only (`reason` also becomes the order's cancel reason). */
    historyNote?: string;
    now: Date;
    check?: (rule: TransitionRule) => void;
  },
): Promise<RestaurantOrder> {
  if (opts.version !== undefined && opts.version !== order.version) {
    throw OrderErrors.stateConflict({ status: order.status, version: order.version });
  }
  // A failed delivery the restaurant closed is finished, even though its status allows moves.
  if (order.closedAt) throw OrderErrors.notAllowed(order.status, to);
  const rule = allowedTransition(order.status, to, actor.kind, order.fulfilment);
  if (!rule) throw OrderErrors.notAllowed(order.status, to);
  if (rule.reasonRequired && !opts.reason) throw OrderErrors.reasonRequired();
  opts.check?.(rule);

  const final: OrderStatus = AUTO_COMPLETE.includes(to) ? 'completed' : to;
  const terminal = TERMINAL_STATUSES.includes(final);
  const [updated] = await tx
    .update(restaurantOrders)
    .set({
      ...opts.set,
      status: final,
      version: sql`${restaurantOrders.version} + 1`,
      updatedAt: opts.now,
      ...(terminal ? { closedAt: opts.now } : {}),
      ...(final === 'completed' ? { completedAt: opts.now } : {}),
      ...(opts.reason !== undefined && opts.reason !== null
        ? { cancelReason: opts.reason, cancelNote: opts.note ?? null }
        : {}),
    })
    .where(
      and(
        eq(restaurantOrders.id, order.id),
        eq(restaurantOrders.version, order.version),
        eq(restaurantOrders.status, order.status),
      ),
    )
    .returning();
  if (!updated) {
    const [current] = await tx
      .select({ status: restaurantOrders.status, version: restaurantOrders.version })
      .from(restaurantOrders)
      .where(eq(restaurantOrders.id, order.id));
    throw OrderErrors.stateConflict(current ?? { status: order.status, version: order.version });
  }
  // F27 (D17): an order that ends without being fulfilled gives its coupon use back.
  if ((COUPON_RELEASE_STATUSES as readonly string[]).includes(final)) {
    await releaseCouponUse(tx, order.id, opts.now);
  }
  // F40: a completed order is one stamp on the customer's card.
  if (final === 'completed') await stampOrder(tx, updated, opts.now);

  await tx.insert(orderStatusHistory).values([
    {
      restaurantOrderId: order.id,
      fromStatus: order.status,
      toStatus: to,
      actorUserId: actor.userId,
      actorRole: actor.role,
      reason: opts.reason ?? opts.historyNote ?? null,
      createdAt: opts.now,
    },
    ...(final !== to
      ? [
          {
            restaurantOrderId: order.id,
            fromStatus: to,
            toStatus: final,
            actorUserId: null,
            actorRole: 'system',
            reason: null,
            createdAt: opts.now,
          },
        ]
      : []),
  ]);
  // F14 §3 → F17: a cancelled order owes nothing; an unpaid COD payment is cancelled.
  if (CANCELLING_STATUSES.includes(final)) {
    await tx
      .update(payments)
      .set({ status: 'cancelled', updatedAt: opts.now })
      .where(and(eq(payments.restaurantOrderId, order.id), eq(payments.status, 'unpaid')));
    // F16: a driver holding the order is freed (their app gets `delivery.unassigned`).
    const freed = await tx
      .update(deliveryAssignments)
      .set({
        status: 'unassigned',
        unassignedAt: opts.now,
        unassignReason: 'order_cancelled',
        version: sql`${deliveryAssignments.version} + 1`,
        updatedAt: opts.now,
      })
      .where(
        and(
          eq(deliveryAssignments.restaurantOrderId, order.id),
          inArray(deliveryAssignments.status, [...ACTIVE_ASSIGNMENT_STATUSES]),
        ),
      )
      .returning();
    for (const a of freed) {
      await tx.insert(deliveryStatusHistory).values({
        assignmentId: a.id,
        fromStatus: null,
        toStatus: 'unassigned',
        actorUserId: actor.userId,
        actorRole: actor.role,
        reason: 'order_cancelled',
        createdAt: opts.now,
      });
      await enqueueEvent(tx, {
        aggregate: 'delivery_assignment',
        aggregateId: a.id,
        eventType: DELIVERY_EVENTS.unassigned,
        payload: {
          assignmentId: a.id,
          orderId: a.restaurantOrderId,
          restaurantId: a.restaurantId,
          driverUserId: a.driverUserId,
          status: a.status,
          version: a.version,
          reason: 'order_cancelled',
        },
      });
    }
  }
  // F16: the food is ready, so a waiting driver may pick it up now. Their app only hears `delivery.*`.
  if (final === 'ready') {
    const [waiting] = await tx
      .select()
      .from(deliveryAssignments)
      .where(
        and(
          eq(deliveryAssignments.restaurantOrderId, order.id),
          inArray(deliveryAssignments.status, ['assigned', 'accepted']),
        ),
      );
    if (waiting) {
      await enqueueEvent(tx, {
        aggregate: 'delivery_assignment',
        aggregateId: waiting.id,
        eventType: DELIVERY_EVENTS.updated,
        payload: {
          assignmentId: waiting.id,
          orderId: order.id,
          restaurantId: waiting.restaurantId,
          driverUserId: waiting.driverUserId,
          status: waiting.status,
          version: waiting.version,
          orderStatus: final,
        },
      });
    }
  }
  await enqueueEvent(tx, {
    aggregate: 'restaurant_order',
    aggregateId: order.id,
    eventType: ORDER_EVENTS.updated,
    payload: orderEventPayload(updated, order.status),
  });
  return updated;
}

/** Merchant views add the current driver assignment (F16). */
export interface MerchantOrderParts extends OrderWithParts {
  delivery: DeliverySummary | null;
}

export interface MerchantOrderDetail extends MerchantOrderParts {
  history: StatusHistoryRow[];
  /** Collections, offline refunds (F17), oldest first. */
  transactions: PaymentTransaction[];
  refunds: Refund[];
}

async function withDeliveries(db: DbOrTx, list: OrderWithParts[]): Promise<MerchantOrderParts[]> {
  const map = await activeDeliveries(
    db,
    list.filter((o) => o.order.fulfilment === 'delivery').map((o) => o.order.id),
  );
  return list.map((o) => ({ ...o, delivery: map.get(o.order.id) ?? null }));
}

/** Staff context: the restaurant and a permission check from the tenant (F03). */
export interface StaffContext {
  restaurantId: string;
  userId: string;
  role: string;
  can: (permission: NonNullable<TransitionRule['permission']>) => boolean;
}

/** One order, locked for the rest of the transaction. */
async function lockOrder(tx: DbOrTx, where: ReturnType<typeof and>) {
  const [order] = await tx.select().from(restaurantOrders).where(where).limit(1).for('update');
  return order ?? null;
}

export function createOrderService({ db }: { db: Db }) {
  async function staffOrder(tx: DbOrTx, ctx: StaffContext, orderId: string) {
    const order = await lockOrder(
      tx,
      and(
        eq(restaurantOrders.id, orderId),
        eq(restaurantOrders.restaurantId, ctx.restaurantId),
        visibleToRestaurant(),
      ),
    );
    if (!order) throw OrderErrors.notFound();
    return order;
  }

  const staffActor = (ctx: StaffContext): OrderActor => ({
    kind: 'staff',
    userId: ctx.userId,
    role: ctx.role,
  });
  const needPermission = (ctx: StaffContext) => (rule: TransitionRule) => {
    if (rule.permission && !ctx.can(rule.permission)) throw OrderErrors.forbidden(rule.permission);
  };

  async function detail(tx: DbOrTx, order: RestaurantOrder): Promise<MerchantOrderDetail> {
    const [parts] = await withDeliveries(tx, await loadOrderParts(tx, [{ order, slug: null }]));
    const paymentId = parts!.payment?.id;
    const history = await statusHistory(tx, order.id);
    const transactions = await (paymentId
      ? tx
          .select()
          .from(paymentTransactions)
          .where(eq(paymentTransactions.paymentId, paymentId))
          .orderBy(asc(paymentTransactions.createdAt))
      : []);
    const refundRows = await tx
      .select()
      .from(refunds)
      .where(eq(refunds.restaurantOrderId, order.id))
      .orderBy(asc(refunds.createdAt));
    return { ...parts!, history, transactions, refunds: refundRows };
  }

  /** P03: search (number, name, phone), fulfilment and payment method filters. */
  function orderFilters(query: MerchantOrdersQuery): (SQL | undefined)[] {
    const out: (SQL | undefined)[] = [];
    if (query.q) {
      const phone = phoneOf(query.q);
      out.push(
        or(
          sql`${restaurantOrders.orderNumber} ilike ${likePattern(query.q)}`,
          sql`${restaurantOrders.contact}->>'name' ilike ${likePattern(query.q)}`,
          phone ? sql`${restaurantOrders.contact}->>'phone' = ${phone}` : undefined,
        ),
      );
    }
    if (query.fulfilment) out.push(eq(restaurantOrders.fulfilment, query.fulfilment));
    if (query.payment?.length) {
      out.push(
        sql`exists (select 1 from ${payments} where ${payments.restaurantOrderId} = ${restaurantOrders.id} and ${inArray(payments.method, query.payment)})`,
      );
    }
    return out;
  }

  return {
    /** active · scheduled (complete lists) · completed (paged, newest first). */
    async list(restaurantId: string, query: MerchantOrdersQuery) {
      const mine = and(eq(restaurantOrders.restaurantId, restaurantId), visibleToRestaurant());
      const range = and(
        query.from ? gte(restaurantOrders.createdAt, query.from) : undefined,
        query.to ? lte(restaurantOrders.createdAt, query.to) : undefined,
        ...orderFilters(query),
      );
      if (query.status === 'completed') {
        const after = query.cursor
          ? sql`(date_trunc('milliseconds', ${restaurantOrders.createdAt}), ${restaurantOrders.id}) < (${query.cursor.createdAt.toISOString()}::timestamptz, ${query.cursor.id}::uuid)`
          : undefined;
        const rows = await db
          .select()
          .from(restaurantOrders)
          .where(and(mine, range, after, isNotNull(restaurantOrders.closedAt)))
          .orderBy(desc(restaurantOrders.createdAt), desc(restaurantOrders.id))
          .limit(ORDER_HISTORY_PAGE_SIZE + 1);
        const page = rows.slice(0, ORDER_HISTORY_PAGE_SIZE);
        return {
          items: await withDeliveries(
            db,
            await loadOrderParts(
              db,
              page.map((order) => ({ order, slug: null })),
            ),
          ),
          next: rows.length > ORDER_HISTORY_PAGE_SIZE ? page.at(-1)! : null,
        };
      }
      const scheduled = query.status === 'scheduled';
      const rows = await db
        .select()
        .from(restaurantOrders)
        .where(
          and(
            mine,
            range,
            inArray(restaurantOrders.status, [...OPEN_ORDER_STATUSES]),
            isNull(restaurantOrders.closedAt),
            scheduled
              ? isNull(restaurantOrders.releasedAt)
              : sql`${restaurantOrders.releasedAt} is not null`,
          ),
        )
        .orderBy(
          scheduled ? asc(restaurantOrders.scheduledFor) : asc(restaurantOrders.releasedAt),
          asc(restaurantOrders.id),
        )
        .limit(ACTIVE_ORDERS_LIMIT);
      return {
        items: await withDeliveries(
          db,
          await loadOrderParts(
            db,
            rows.map((order) => ({ order, slug: null })),
          ),
        ),
        next: null,
      };
    },

    async get(restaurantId: string, orderId: string): Promise<MerchantOrderDetail> {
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
      if (!order) throw OrderErrors.notFound();
      return detail(db, order);
    },

    /**
     * Accept with a prep time. ASAP: ready = now + prep. Scheduled: ready in time for the slot.
     * Delivery adds the travel time for the expected delivery.
     */
    async accept(ctx: StaffContext, orderId: string, body: AcceptOrderBody, now = new Date()) {
      return db.transaction(async (tx) => {
        const order = await staffOrder(tx, ctx, orderId);
        const travel = await travelMinutes(tx, order);
        const min = 60_000;
        let ready = new Date(now.getTime() + body.prepMinutes * min);
        let delivery: Date | null =
          order.fulfilment === 'delivery' ? new Date(ready.getTime() + travel * min) : null;
        if (order.scheduledFor) {
          const target = order.scheduledFor.getTime();
          const readyForSlot = order.fulfilment === 'delivery' ? target - travel * min : target;
          if (readyForSlot > ready.getTime()) {
            ready = new Date(readyForSlot);
            delivery = order.fulfilment === 'delivery' ? new Date(target) : null;
          }
        }
        const updated = await transition(tx, order, 'accepted', staffActor(ctx), {
          version: body.version,
          now,
          check: needPermission(ctx),
          set: {
            acceptedAt: now,
            prepMinutes: body.prepMinutes,
            estimatedReadyAt: ready,
            estimatedDeliveryAt: delivery,
          },
        });
        return detail(tx, updated);
      });
    },

    async reject(ctx: StaffContext, orderId: string, body: RejectOrderBody, now = new Date()) {
      return db.transaction(async (tx) => {
        const order = await staffOrder(tx, ctx, orderId);
        const updated = await transition(tx, order, 'rejected', staffActor(ctx), {
          version: body.version,
          reason: body.reason,
          note: body.note,
          now,
          check: needPermission(ctx),
        });
        return detail(tx, updated);
      });
    },

    /** preparing, ready, picked up (pickup orders), cancelled by the restaurant. */
    async setStatus(ctx: StaffContext, orderId: string, body: OrderStatusBody, now = new Date()) {
      return db.transaction(async (tx) => {
        const order = await staffOrder(tx, ctx, orderId);
        const handsOver = body.to === 'picked_up' && order.minAge !== null;
        if (handsOver && !body.idChecked) throw OrderErrors.idCheckRequired(order.minAge!);
        const updated = await transition(tx, order, body.to, staffActor(ctx), {
          ...(handsOver ? { historyNote: 'id_checked' } : {}),
          version: body.version,
          reason: body.reason ?? null,
          note: body.note,
          now,
          check: needPermission(ctx),
          set: body.to === 'ready' ? { readyAt: now } : {},
        });
        return detail(tx, updated);
      });
    },

    /** The customer (or guest) cancels before the restaurant accepts (F14 §3). */
    async cancelByCustomer(
      actor: CheckoutActor | null,
      orderId: string,
      version: number | undefined,
      now = new Date(),
    ) {
      if (!actor) throw Errors.unauthorized();
      return db.transaction(async (tx) => {
        const [row] = await tx
          .select({ order: restaurantOrders, checkout: checkouts })
          .from(restaurantOrders)
          .innerJoin(checkouts, eq(checkouts.id, restaurantOrders.checkoutId))
          .where(eq(restaurantOrders.id, orderId))
          .limit(1)
          .for('update', { of: restaurantOrders });
        const mine =
          row &&
          (actor.kind === 'customer'
            ? row.checkout.customerId === actor.userId
            : row.checkout.customerId === null && row.checkout.contactPhone === actor.phone);
        if (!mine) throw OrderErrors.notFound();
        return transition(
          tx,
          row.order,
          'cancelled_by_customer',
          {
            kind: 'customer',
            userId: actor.kind === 'customer' ? actor.userId : null,
            role: actor.kind,
          },
          { ...(version !== undefined ? { version } : {}), reason: 'customer_cancelled', now },
        );
      });
    },

    /** Support cancels any unfinished order, with a reason (audited). */
    async cancelByAdmin(
      ctx: AuditContext,
      orderId: string,
      body: AdminCancelBody,
      now = new Date(),
    ) {
      return db.transaction(async (tx) => {
        const order = await lockOrder(tx, eq(restaurantOrders.id, orderId));
        if (!order) throw OrderErrors.notFound();
        const updated = await transition(
          tx,
          order,
          'cancelled_by_admin',
          { kind: 'admin', userId: ctx.actorUserId ?? null, role: ctx.actorRole },
          { reason: body.reason, note: body.note, now },
        );
        await recordAudit(tx, ctx, {
          action: 'order.cancel',
          entity: 'restaurant_order',
          entityId: order.id,
          restaurantId: order.restaurantId,
          before: { status: order.status },
          after: { status: updated.status, reason: body.reason },
        });
        return detail(tx, updated);
      });
    },
  };
}

export type OrderService = ReturnType<typeof createOrderService>;

/**
 * The worker's lifecycle sweep (every 15 s; idempotent, safe with several workers):
 * 1. scheduled orders whose alarm time came → released (`order.released`);
 * 2. placed orders unaccepted for 3 minutes → escalated once (`order.escalated`, SMS);
 * 3. placed orders unaccepted for 8 minutes → expired (D9), the customer is told.
 */
export async function runOrderLifecycle(db: Db, now = new Date()) {
  const minutesAgo = (m: number) => new Date(now.getTime() - m * 60_000);
  // Escalation and expiry times are platform settings (F21).
  const settings = await loadSettings(db);

  const released = await db.transaction(async (tx) => {
    const rows = await tx
      .update(restaurantOrders)
      .set({ releasedAt: now, updatedAt: now })
      .where(
        and(
          isNull(restaurantOrders.releasedAt),
          inArray(restaurantOrders.status, ['placed', 'accepted']),
          sql`${restaurantOrders.scheduledFor} - make_interval(mins => ${restaurantOrders.prepMinutes} + ${SCHEDULED_ALARM_LEAD_MINUTES}) <= ${now.toISOString()}::timestamptz`,
        ),
      )
      .returning();
    for (const order of rows) {
      await enqueueEvent(tx, {
        aggregate: 'restaurant_order',
        aggregateId: order.id,
        eventType: ORDER_EVENTS.released,
        payload: orderEventPayload(order, null),
      });
    }
    return rows.length;
  });

  const escalated = await db.transaction(async (tx) => {
    const rows = await tx
      .update(restaurantOrders)
      .set({ escalatedAt: now })
      .where(
        and(
          eq(restaurantOrders.status, 'placed'),
          isNull(restaurantOrders.escalatedAt),
          lte(restaurantOrders.releasedAt, minutesAgo(settings['orders.ack_escalation_minutes'])),
        ),
      )
      .returning();
    for (const order of rows) {
      await enqueueEvent(tx, {
        aggregate: 'restaurant_order',
        aggregateId: order.id,
        eventType: ORDER_EVENTS.escalated,
        payload: orderEventPayload(order, null),
      });
    }
    return rows.length;
  });

  const due = await db
    .select({ id: restaurantOrders.id })
    .from(restaurantOrders)
    .where(
      and(
        eq(restaurantOrders.status, 'placed'),
        lte(restaurantOrders.releasedAt, minutesAgo(settings['orders.auto_expire_minutes'])),
      ),
    )
    .limit(500);
  let expired = 0;
  for (const { id } of due) {
    try {
      await db.transaction(async (tx) => {
        const order = await lockOrder(
          tx,
          and(eq(restaurantOrders.id, id), eq(restaurantOrders.status, 'placed')),
        );
        if (!order) return; // accepted or cancelled meanwhile
        await transition(tx, order, 'expired', SYSTEM_ORDER_ACTOR, {
          reason: 'not_accepted',
          now,
        });
        expired++;
      });
    } catch (err) {
      if (!(err instanceof AppError)) throw err; // a lost race is fine; the next sweep retries
    }
  }
  return { released, escalated, expired };
}

import { and, desc, eq, inArray, isNull, lt, notInArray, sql } from 'drizzle-orm';
import type { Db } from '../config/db.js';
import {
  ACTIVE_ASSIGNMENT_STATUSES,
  ASSIGNABLE_ORDER_STATUSES,
  DELIVERY_EVENTS,
  DELIVERY_PIN_ATTEMPTS,
  type HandoverMethod,
  NO_SHOW_REASONS,
  REASSIGNABLE_STATUSES,
  REQUIRE_SHIFT_FOR_ASSIGNMENT,
  TASK_HISTORY_PAGE_SIZE,
} from '../config/delivery.js';
import { PAYMENT_EVENTS } from '../config/payments.js';
import { roleHasPermission } from '../config/permissions.js';
import {
  deliveryAssignments,
  deliveryStatusHistory,
  driverShifts,
  type AssignmentStatus,
  type DeliveryAssignment,
} from '../models/delivery.js';
import { restaurants } from '../models/merchants.js';
import {
  checkouts,
  orderStatusHistory,
  payments,
  restaurantOrders,
  type RestaurantOrder,
} from '../models/orders.js';
import { customers } from '../models/users.js';
import type { DbOrTx } from '../repositories/users.repository.js';
import { safeEqual } from '../utils/crypto.js';
import { AppError, Errors } from '../utils/errors.js';
import {
  collectionsOf,
  type CompleteTaskBody,
  type FailTaskBody,
  type TaskListQuery,
} from '../validators/delivery.validators.js';
import type { AccessService, MerchantAccess } from './access.service.js';
import { ORDER_EVENTS } from './checkout.service.js';
import { loadOrderParts, orderEventPayload, type OrderWithParts } from './order-read.js';
import {
  OrderErrors,
  SYSTEM_ORDER_ACTOR,
  transition,
  type OrderActor,
  type StaffContext,
} from './order.service.js';
import { enqueueEvent } from './outbox.service.js';
import { recordCollection } from './payment-collect.js';

/*
 * Delivery operations (F16): driver shifts, assignment of delivery orders to the restaurant's own
 * drivers, and the driver's task flow. The order's own status follows through `transition`
 * (out_for_delivery, delivered → completed, delivery_failed); the payment is settled on delivery.
 */

export { DELIVERY_EVENTS } from '../config/delivery.js';
export { activeDeliveries, type DeliverySummary } from './delivery-read.js';
export { PAYMENT_EVENTS } from '../config/payments.js';

export const DeliveryErrors = {
  notAssignable: (status: string) =>
    new AppError('ORDER_NOT_ASSIGNABLE', 409, 'This order cannot get a driver now', { status }),
  notReady: (status: string) =>
    new AppError('ORDER_NOT_READY', 409, 'The order is not ready yet; ask the kitchen', {
      status,
    }),
  stateConflict: (current: { status: AssignmentStatus; version: number }) =>
    new AppError(
      'ASSIGNMENT_STATE_CONFLICT',
      409,
      'The delivery changed in the meantime; reload it',
      { current },
    ),
  notOnShift: () =>
    new AppError('DRIVER_NOT_ON_SHIFT', 409, 'The driver has not started a shift here'),
  pinInvalid: (attemptsLeft: number) =>
    new AppError('DELIVERY_PIN_INVALID', 422, 'This is not the code of this order', {
      attemptsLeft,
    }),
  pinLocked: () =>
    new AppError(
      'DELIVERY_PIN_LOCKED',
      409,
      'Too many wrong codes; finish the delivery with a reason instead',
    ),
  idCheckRequired: (minAge: number) =>
    new AppError(
      'ID_CHECK_REQUIRED',
      422,
      `Check that the receiver is at least ${minAge} and confirm it`,
      { minAge },
    ),
  collectionRequired: () =>
    new AppError('COLLECTION_REQUIRED', 400, 'Record how the customer paid (cash or terminal)'),
  paymentConflict: (status: string) =>
    new AppError('PAYMENT_STATE_CONFLICT', 409, 'The payment cannot be collected now', {
      status,
    }),
  activeTasks: (count: number) =>
    new AppError('ACTIVE_TASKS', 409, 'Finish or hand back your deliveries first', { count }),
  notFailed: (status: string) =>
    new AppError('ORDER_NOT_FAILED', 409, 'Only an open failed delivery can be closed', {
      status,
    }),
};

const ACTIVE = [...ACTIVE_ASSIGNMENT_STATUSES];

/** Restaurants in which this person may drive (role driver; owners hold every permission). */
export const drivingRestaurants = (access: MerchantAccess) =>
  access.restaurants
    .filter((r) => r.roles.some((role) => roleHasPermission(role, 'delivery.own')))
    .map((r) => r.id);

interface Actor {
  userId: string | null;
  role: string;
}

/** One assignment step: optimistic UPDATE (version + status), history row, outbox event. */
async function moveAssignment(
  tx: DbOrTx,
  a: DeliveryAssignment,
  to: AssignmentStatus,
  actor: Actor,
  opts: {
    now: Date;
    version?: number | undefined;
    reason?: string | null;
    set?: Partial<typeof deliveryAssignments.$inferInsert>;
    event?: string;
    extra?: Record<string, unknown>;
  },
): Promise<DeliveryAssignment> {
  if (opts.version !== undefined && opts.version !== a.version) {
    throw DeliveryErrors.stateConflict({ status: a.status, version: a.version });
  }
  const [updated] = await tx
    .update(deliveryAssignments)
    .set({
      ...opts.set,
      status: to,
      version: sql`${deliveryAssignments.version} + 1`,
      updatedAt: opts.now,
    })
    .where(
      and(
        eq(deliveryAssignments.id, a.id),
        eq(deliveryAssignments.version, a.version),
        eq(deliveryAssignments.status, a.status),
      ),
    )
    .returning();
  if (!updated) throw DeliveryErrors.stateConflict({ status: a.status, version: a.version });
  await tx.insert(deliveryStatusHistory).values({
    assignmentId: a.id,
    fromStatus: a.status,
    toStatus: to,
    actorUserId: actor.userId,
    actorRole: actor.role,
    reason: opts.reason ?? null,
    createdAt: opts.now,
  });
  await enqueueEvent(tx, {
    aggregate: 'delivery_assignment',
    aggregateId: a.id,
    eventType: opts.event ?? DELIVERY_EVENTS.updated,
    payload: assignmentPayload(updated, opts.extra),
  });
  return updated;
}

function assignmentPayload(a: DeliveryAssignment, extra: Record<string, unknown> = {}) {
  return {
    assignmentId: a.id,
    orderId: a.restaurantOrderId,
    restaurantId: a.restaurantId,
    driverUserId: a.driverUserId,
    status: a.status,
    version: a.version,
    ...extra,
  };
}

async function openShift(tx: DbOrTx, driverUserId: string, restaurantId: string) {
  const [shift] = await tx
    .select()
    .from(driverShifts)
    .where(
      and(
        eq(driverShifts.driverUserId, driverUserId),
        eq(driverShifts.restaurantId, restaurantId),
        isNull(driverShifts.endedAt),
      ),
    )
    .limit(1);
  return shift ?? null;
}

/** A collection without an open shift opens one (`started_by = auto`), ended by the driver. */
async function autoStartShift(tx: DbOrTx, driverUserId: string, restaurantId: string, now: Date) {
  const [shift] = await tx
    .insert(driverShifts)
    .values({ restaurantId, driverUserId, startedAt: now, startedBy: 'auto' })
    .onConflictDoNothing()
    .returning();
  return shift ?? (await openShift(tx, driverUserId, restaurantId))!;
}

async function lockOrder(tx: DbOrTx, orderId: string, restaurantId?: string) {
  const [order] = await tx
    .select()
    .from(restaurantOrders)
    .where(
      and(
        eq(restaurantOrders.id, orderId),
        restaurantId ? eq(restaurantOrders.restaurantId, restaurantId) : undefined,
      ),
    )
    .limit(1)
    .for('update');
  return order ?? null;
}

async function activeAssignment(tx: DbOrTx, orderId: string) {
  const [a] = await tx
    .select()
    .from(deliveryAssignments)
    .where(
      and(
        eq(deliveryAssignments.restaurantOrderId, orderId),
        inArray(deliveryAssignments.status, ACTIVE),
      ),
    )
    .limit(1)
    .for('update');
  return a ?? null;
}

/**
 * A driver lost access (deactivated, removed, or no longer a driver there, F15): their active
 * deliveries go back to the restaurant (unassigned, with an alert event); an order already on the
 * road returns to `ready`. Their open shifts in those restaurants end. Runs in the caller's
 * transaction.
 */
export async function releaseDriverTasks(
  tx: DbOrTx,
  input: {
    driverUserId: string;
    merchantId: string;
    keepRestaurantIds?: readonly string[];
    reason: string;
    now?: Date;
  },
): Promise<number> {
  const now = input.now ?? new Date();
  const keep = input.keepRestaurantIds ?? [];
  const rows = await tx
    .select({ a: deliveryAssignments })
    .from(deliveryAssignments)
    .innerJoin(restaurants, eq(restaurants.id, deliveryAssignments.restaurantId))
    .where(
      and(
        eq(deliveryAssignments.driverUserId, input.driverUserId),
        eq(restaurants.merchantId, input.merchantId),
        inArray(deliveryAssignments.status, ACTIVE),
        keep.length ? notInArray(deliveryAssignments.restaurantId, [...keep]) : undefined,
      ),
    )
    .for('update', { of: deliveryAssignments });
  const system: Actor = { userId: null, role: 'system' };
  for (const { a } of rows) {
    await moveAssignment(tx, a, 'unassigned', system, {
      now,
      reason: input.reason,
      set: { unassignedAt: now, unassignReason: input.reason },
      event: DELIVERY_EVENTS.unassigned,
      extra: { reason: input.reason },
    });
    if (a.status === 'out_for_delivery') {
      const order = await lockOrder(tx, a.restaurantOrderId);
      if (order?.status === 'out_for_delivery') {
        await transition(tx, order, 'ready', SYSTEM_ORDER_ACTOR, {
          reason: 'driver_removed',
          now,
        });
      }
    }
  }
  await tx
    .update(driverShifts)
    .set({ endedAt: now, endedBy: 'deactivated' })
    .where(
      and(
        eq(driverShifts.driverUserId, input.driverUserId),
        isNull(driverShifts.endedAt),
        inArray(
          driverShifts.restaurantId,
          tx
            .select({ id: restaurants.id })
            .from(restaurants)
            .where(eq(restaurants.merchantId, input.merchantId)),
        ),
        keep.length ? notInArray(driverShifts.restaurantId, [...keep]) : undefined,
      ),
    );
  return rows.length;
}

export interface TaskRow {
  assignment: DeliveryAssignment;
  restaurantName: string;
  parts: OrderWithParts;
}

export interface DriverInfo {
  userId: string;
  firstName: string | null;
  lastName: string | null;
  phone: string | null;
  onShift: boolean;
  shiftStartedAt: Date | null;
  activeTasks: number;
}

export function createDeliveryService({ db, access }: { db: Db; access: AccessService }) {
  async function taskRows(where: ReturnType<typeof and>, limit: number): Promise<TaskRow[]> {
    const rows = await db
      .select({ assignment: deliveryAssignments, order: restaurantOrders, name: restaurants.name })
      .from(deliveryAssignments)
      .innerJoin(restaurantOrders, eq(restaurantOrders.id, deliveryAssignments.restaurantOrderId))
      .innerJoin(restaurants, eq(restaurants.id, deliveryAssignments.restaurantId))
      .where(where)
      .orderBy(desc(deliveryAssignments.assignedAt), desc(deliveryAssignments.id))
      .limit(limit);
    const parts = await loadOrderParts(
      db,
      rows.map((r) => ({ order: r.order, slug: null })),
    );
    return rows.map((r, i) => ({
      assignment: r.assignment,
      restaurantName: r.name,
      parts: parts[i]!,
    }));
  }

  /** The driver's own assignment, in a restaurant they still drive for (else 404). */
  async function ownAssignment(tx: DbOrTx, driver: MerchantAccess, id: string) {
    const allowed = drivingRestaurants(driver);
    const [a] = await tx
      .select()
      .from(deliveryAssignments)
      .where(
        and(
          eq(deliveryAssignments.id, id),
          eq(deliveryAssignments.driverUserId, driver.userId),
          allowed.length ? inArray(deliveryAssignments.restaurantId, allowed) : sql`false`,
        ),
      )
      .limit(1)
      .for('update');
    if (!a) throw Errors.notFound('Delivery');
    return a;
  }

  const driverActor = (driver: MerchantAccess): Actor => ({
    userId: driver.userId,
    role: 'driver',
  });
  const driverOrderActor = (driver: MerchantAccess): OrderActor => ({
    kind: 'driver',
    userId: driver.userId,
    role: 'driver',
  });

  async function getTaskRow(driver: MerchantAccess, id: string): Promise<TaskRow> {
    const [row] = await taskRows(
      and(
        eq(deliveryAssignments.id, id),
        eq(deliveryAssignments.driverUserId, driver.userId),
        inArray(deliveryAssignments.restaurantId, drivingRestaurants(driver)),
      ),
      1,
    );
    if (!row) throw Errors.notFound('Delivery');
    return row;
  }

  /** Runs a driver step and returns the fresh task. */
  async function driverStep(
    driver: MerchantAccess,
    id: string,
    step: (tx: DbOrTx, a: DeliveryAssignment) => Promise<void>,
  ) {
    await db.transaction(async (tx) => step(tx, await ownAssignment(tx, driver, id)));
    return getTaskRow(driver, id);
  }

  /**
   * F33: checks the customer's code before the delivery is finished. Its own small transaction:
   * a wrong try must stay counted although nothing else happens.
   */
  async function checkPin(driver: MerchantAccess, id: string, pin: string | undefined) {
    if (!pin) return;
    const failure = await db.transaction(async (tx) => {
      const a = await ownAssignment(tx, driver, id);
      if (a.status !== 'out_for_delivery') return null; // a replay, or refused by the step itself
      const [order] = await tx
        .select({ pin: restaurantOrders.deliveryPin })
        .from(restaurantOrders)
        .where(eq(restaurantOrders.id, a.restaurantOrderId));
      if (!order?.pin) return null;
      if (a.pinAttempts >= DELIVERY_PIN_ATTEMPTS) return DeliveryErrors.pinLocked();
      if (safeEqual(order.pin, pin)) return null;
      await tx
        .update(deliveryAssignments)
        .set({ pinAttempts: a.pinAttempts + 1 })
        .where(eq(deliveryAssignments.id, a.id));
      const left = DELIVERY_PIN_ATTEMPTS - a.pinAttempts - 1;
      return left > 0 ? DeliveryErrors.pinInvalid(left) : DeliveryErrors.pinLocked();
    });
    if (failure) throw failure;
  }

  const handoverOf = (order: RestaurantOrder, body: CompleteTaskBody): HandoverMethod | null =>
    order.deliveryPin ? (body.pin ? 'pin' : (body.handover ?? 'unconfirmed')) : null;

  function requireStatus(a: DeliveryAssignment, from: readonly AssignmentStatus[]) {
    if (!from.includes(a.status)) {
      throw DeliveryErrors.stateConflict({ status: a.status, version: a.version });
    }
  }

  async function staffActive(tx: DbOrTx, ctx: StaffContext, orderId: string) {
    const order = await lockOrder(tx, orderId, ctx.restaurantId);
    if (!order) throw OrderErrors.notFound();
    return order;
  }

  return {
    // ---------- shifts (driver) ----------

    /** Starts (or returns the already open) shift in a restaurant the person drives for. */
    async startShift(driver: MerchantAccess, restaurantId: string, now = new Date()) {
      if (!drivingRestaurants(driver).includes(restaurantId)) throw Errors.notFound('Restaurant');
      const existing = await openShift(db, driver.userId, restaurantId);
      if (existing) return { shift: existing, created: false };
      const [shift] = await db
        .insert(driverShifts)
        .values({ restaurantId, driverUserId: driver.userId, startedAt: now })
        .onConflictDoNothing()
        .returning();
      // A parallel start won the race: return that one.
      return shift
        ? { shift, created: true }
        : { shift: (await openShift(db, driver.userId, restaurantId))!, created: false };
    },

    async endShift(driver: MerchantAccess, shiftId: string, now = new Date()) {
      return db.transaction(async (tx) => {
        const [shift] = await tx
          .select()
          .from(driverShifts)
          .where(and(eq(driverShifts.id, shiftId), eq(driverShifts.driverUserId, driver.userId)))
          .limit(1)
          .for('update');
        if (!shift) throw Errors.notFound('Shift');
        if (shift.endedAt) return shift;
        const [open] = await tx
          .select({ n: sql<number>`count(*)::int` })
          .from(deliveryAssignments)
          .where(
            and(
              eq(deliveryAssignments.driverUserId, driver.userId),
              eq(deliveryAssignments.restaurantId, shift.restaurantId),
              inArray(deliveryAssignments.status, ACTIVE),
            ),
          );
        if ((open?.n ?? 0) > 0) throw DeliveryErrors.activeTasks(open!.n);
        const [ended] = await tx
          .update(driverShifts)
          .set({ endedAt: now, endedBy: 'driver' })
          .where(eq(driverShifts.id, shift.id))
          .returning();
        return ended!;
      });
    },

    async currentShifts(driver: MerchantAccess) {
      return db
        .select()
        .from(driverShifts)
        .where(and(eq(driverShifts.driverUserId, driver.userId), isNull(driverShifts.endedAt)));
    },

    // ---------- tasks (driver, own only) ----------

    async listTasks(driver: MerchantAccess, query: TaskListQuery) {
      const allowed = drivingRestaurants(driver);
      if (allowed.length === 0) return { items: [], next: null };
      const mine = and(
        eq(deliveryAssignments.driverUserId, driver.userId),
        inArray(deliveryAssignments.restaurantId, allowed),
      );
      if (query.status === 'active') {
        return {
          items: await taskRows(and(mine, inArray(deliveryAssignments.status, ACTIVE)), 200),
          next: null,
        };
      }
      const rows = await taskRows(
        and(
          mine,
          notInArray(deliveryAssignments.status, ACTIVE),
          query.before ? lt(deliveryAssignments.assignedAt, query.before) : undefined,
        ),
        TASK_HISTORY_PAGE_SIZE + 1,
      );
      const page = rows.slice(0, TASK_HISTORY_PAGE_SIZE);
      return {
        items: page,
        next: rows.length > TASK_HISTORY_PAGE_SIZE ? page.at(-1)!.assignment.assignedAt : null,
      };
    },

    getTask: getTaskRow,

    /** "Seen, I'll take it." */
    async accept(driver: MerchantAccess, id: string, version?: number, now = new Date()) {
      return driverStep(driver, id, async (tx, a) => {
        if (a.status === 'accepted') return; // offline replay
        requireStatus(a, ['assigned']);
        await moveAssignment(tx, a, 'accepted', driverActor(driver), {
          now,
          version,
          set: { acceptedAt: now },
        });
      });
    },

    /** The food is in the bag. Only once the kitchen marked the order ready. */
    async pickedUp(driver: MerchantAccess, id: string, version?: number, now = new Date()) {
      return driverStep(driver, id, async (tx, a) => {
        if (a.status === 'picked_up') return;
        requireStatus(a, ['assigned', 'accepted']);
        const order = await lockOrder(tx, a.restaurantOrderId);
        if (order?.status !== 'ready') throw DeliveryErrors.notReady(order?.status ?? 'unknown');
        await moveAssignment(tx, a, 'picked_up', driverActor(driver), {
          now,
          version,
          set: { pickedUpAt: now, acceptedAt: a.acceptedAt ?? now },
        });
      });
    },

    /** On the road: the customer is told (order.updated → checkout room; SMS with F18). */
    async outForDelivery(driver: MerchantAccess, id: string, version?: number, now = new Date()) {
      return driverStep(driver, id, async (tx, a) => {
        if (a.status === 'out_for_delivery') return;
        requireStatus(a, ['picked_up']);
        const order = (await lockOrder(tx, a.restaurantOrderId))!;
        await moveAssignment(tx, a, 'out_for_delivery', driverActor(driver), {
          now,
          version,
          set: { outForDeliveryAt: now },
        });
        await transition(tx, order, 'out_for_delivery', driverOrderActor(driver), { now });
      });
    },

    /**
     * Delivered, with how the customer paid (F16 §3, F17): the payment becomes paid, the
     * collection is recorded against the driver's open shift, and the order completes.
     */
    async complete(driver: MerchantAccess, id: string, body: CompleteTaskBody, now = new Date()) {
      await checkPin(driver, id, body.pin);
      return driverStep(driver, id, async (tx, a) => {
        if (a.status === 'delivered') return;
        requireStatus(a, ['out_for_delivery']);
        const order = (await lockOrder(tx, a.restaurantOrderId))!;
        // F37: an age-restricted order goes to a person who showed ID, never to a doorstep.
        if (order.minAge && (!body.idChecked || body.handover === 'left_at_door')) {
          throw DeliveryErrors.idCheckRequired(order.minAge);
        }
        const [payment] = await tx
          .select()
          .from(payments)
          .where(eq(payments.restaurantOrderId, order.id))
          .limit(1)
          .for('update');
        if (payment) {
          if (payment.status === 'unpaid') {
            const parts = collectionsOf(body);
            if (parts === 'prepaid') throw DeliveryErrors.collectionRequired();
            // Every collection belongs to a shift, so no cash escapes reconciliation (F17).
            const shift =
              (await openShift(tx, driver.userId, a.restaurantId)) ??
              (await autoStartShift(tx, driver.userId, a.restaurantId, now));
            await recordCollection(tx, {
              payment,
              collections: parts,
              confirmedBy: 'driver',
              recordedBy: driver.userId,
              shiftId: shift.id,
              assignmentId: a.id,
              now,
            });
          } else if (payment.status !== 'paid') {
            throw DeliveryErrors.paymentConflict(payment.status);
          }
        }
        await moveAssignment(tx, a, 'delivered', driverActor(driver), {
          now,
          version: body.version,
          set: {
            deliveredAt: now,
            handover: handoverOf(order, body),
            idCheckedAt: order.minAge ? now : null,
          },
        });
        await transition(tx, order, 'delivered', driverOrderActor(driver), { now });
      });
    },

    /** Could not deliver. The restaurant then retries or closes it (payment uncollected). */
    async fail(driver: MerchantAccess, id: string, body: FailTaskBody, now = new Date()) {
      return driverStep(driver, id, async (tx, a) => {
        if (a.status === 'failed') return;
        requireStatus(a, ['out_for_delivery']);
        const order = (await lockOrder(tx, a.restaurantOrderId))!;
        await moveAssignment(tx, a, 'failed', driverActor(driver), {
          now,
          version: body.version,
          reason: body.reason,
          set: { failedAt: now, failReason: body.reason, failNote: body.note ?? null },
          event: DELIVERY_EVENTS.failed,
          extra: { reason: body.reason, orderNumber: order.orderNumber },
        });
        await transition(tx, order, 'delivery_failed', driverOrderActor(driver), {
          reason: body.reason,
          note: body.note ?? null,
          now,
        });
      });
    },

    // ---------- merchant side ----------

    /** Drivers of the restaurant with their shift state and current load. */
    async listDrivers(restaurantId: string, onShiftOnly: boolean): Promise<DriverInfo[]> {
      const rows = await db.execute<{
        user_id: string;
        first_name: string | null;
        last_name: string | null;
        phone: string | null;
        started_at: Date | null;
        active: number;
      }>(sql`
        select u.id as user_id, u.first_name, u.last_name, u.phone_e164 as phone,
               s.started_at,
               (select count(*)::int from delivery_assignments a
                 where a.driver_user_id = u.id and a.restaurant_id = ${restaurantId}
                   and a.status in ('assigned', 'accepted', 'picked_up', 'out_for_delivery')) as active
        from membership_restaurant_roles r
        join merchant_memberships m on m.id = r.membership_id and m.status = 'active'
        join users u on u.id = m.user_id and u.status = 'active'
        left join driver_shifts s on s.driver_user_id = u.id and s.restaurant_id = r.restaurant_id
                                 and s.ended_at is null
        where r.restaurant_id = ${restaurantId} and r.role = 'driver'
        order by (s.started_at is null), u.first_name, u.last_name`);
      return rows.rows
        .map((r) => ({
          userId: r.user_id,
          firstName: r.first_name,
          lastName: r.last_name,
          phone: r.phone,
          onShift: r.started_at !== null,
          shiftStartedAt: r.started_at ? new Date(r.started_at) : null,
          activeTasks: Number(r.active),
        }))
        .filter((d) => !onShiftOnly || d.onShift);
    },

    /**
     * Assigns (or re-assigns, until the food leaves) a delivery order to a driver of the
     * restaurant. Not on shift: a warning (F16 §3, configurable).
     */
    async assign(ctx: StaffContext, orderId: string, driverUserId: string, now = new Date()) {
      const driverAccess = await access.get(driverUserId);
      const canDrive =
        !!driverAccess && drivingRestaurants(driverAccess).includes(ctx.restaurantId);
      if (!canDrive) throw Errors.notFound('Driver');
      return db.transaction(async (tx) => {
        const order = await staffActive(tx, ctx, orderId);
        if (
          order.fulfilment !== 'delivery' ||
          order.closedAt ||
          !(ASSIGNABLE_ORDER_STATUSES as readonly string[]).includes(order.status)
        ) {
          throw DeliveryErrors.notAssignable(order.status);
        }
        const current = await activeAssignment(tx, order.id);
        if (current) {
          if (!(REASSIGNABLE_STATUSES as readonly string[]).includes(current.status)) {
            throw DeliveryErrors.notAssignable(order.status);
          }
          if (current.driverUserId === driverUserId) return { assignment: current, warnings: [] };
        }
        const shift = await openShift(tx, driverUserId, ctx.restaurantId);
        if (!shift && REQUIRE_SHIFT_FOR_ASSIGNMENT) throw DeliveryErrors.notOnShift();
        const staff: Actor = { userId: ctx.userId, role: ctx.role };
        if (current) {
          await moveAssignment(tx, current, 'unassigned', staff, {
            now,
            reason: 'reassigned',
            set: { unassignedAt: now, unassignReason: 'reassigned' },
            event: DELIVERY_EVENTS.unassigned,
            extra: { reason: 'reassigned' },
          });
        }
        const [assignment] = await tx
          .insert(deliveryAssignments)
          .values({
            restaurantOrderId: order.id,
            restaurantId: ctx.restaurantId,
            driverUserId,
            shiftId: shift?.id ?? null,
            assignedBy: ctx.userId,
            assignedAt: now,
            createdAt: now,
            updatedAt: now,
          })
          .returning();
        await tx.insert(deliveryStatusHistory).values({
          assignmentId: assignment!.id,
          fromStatus: null,
          toStatus: 'assigned',
          actorUserId: ctx.userId,
          actorRole: ctx.role,
          createdAt: now,
        });
        await enqueueEvent(tx, {
          aggregate: 'delivery_assignment',
          aggregateId: assignment!.id,
          eventType: DELIVERY_EVENTS.assigned,
          payload: assignmentPayload(assignment!, {
            orderNumber: order.orderNumber,
            previousDriverUserId: current?.driverUserId ?? null,
          }),
        });
        return { assignment: assignment!, warnings: shift ? [] : ['DRIVER_NOT_ON_SHIFT'] };
      });
    },

    async unassign(ctx: StaffContext, orderId: string, now = new Date()) {
      return db.transaction(async (tx) => {
        const order = await staffActive(tx, ctx, orderId);
        const current = await activeAssignment(tx, order.id);
        if (!current) throw Errors.notFound('Delivery assignment');
        if (!(REASSIGNABLE_STATUSES as readonly string[]).includes(current.status)) {
          throw DeliveryErrors.notAssignable(order.status);
        }
        return moveAssignment(
          tx,
          current,
          'unassigned',
          { userId: ctx.userId, role: ctx.role },
          {
            now,
            reason: 'unassigned_by_staff',
            set: { unassignedAt: now, unassignReason: 'unassigned_by_staff' },
            event: DELIVERY_EVENTS.unassigned,
            extra: { reason: 'unassigned_by_staff' },
          },
        );
      });
    },

    /** After a failed delivery: back to `ready`, to be assigned again. */
    async retry(ctx: StaffContext, orderId: string, version?: number, now = new Date()) {
      return db.transaction(async (tx) => {
        const order = await staffActive(tx, ctx, orderId);
        return transition(
          tx,
          order,
          'ready',
          { kind: 'staff', userId: ctx.userId, role: ctx.role },
          {
            ...(version !== undefined ? { version } : {}),
            now,
            set: { readyAt: now },
            check: (rule) => {
              if (rule.permission && !ctx.can(rule.permission)) {
                throw OrderErrors.forbidden(rule.permission);
              }
            },
          },
        );
      });
    },

    /**
     * Closes a failed delivery for good: the payment is `uncollected`, and a no-answer or refusal
     * counts as a no-show for the customer (COD limits, F13/F17).
     */
    async close(ctx: StaffContext, orderId: string, version?: number, now = new Date()) {
      return db.transaction(async (tx) => {
        const order = await staffActive(tx, ctx, orderId);
        if (version !== undefined && version !== order.version) {
          throw OrderErrors.stateConflict({ status: order.status, version: order.version });
        }
        if (order.status !== 'delivery_failed' || order.closedAt) {
          throw DeliveryErrors.notFailed(order.status);
        }
        const [closed] = await tx
          .update(restaurantOrders)
          .set({
            closedAt: now,
            updatedAt: now,
            version: sql`${restaurantOrders.version} + 1`,
          })
          .where(
            and(eq(restaurantOrders.id, order.id), eq(restaurantOrders.version, order.version)),
          )
          .returning();
        await tx.insert(orderStatusHistory).values({
          restaurantOrderId: order.id,
          fromStatus: 'delivery_failed',
          toStatus: 'delivery_failed',
          actorUserId: ctx.userId,
          actorRole: ctx.role,
          reason: 'closed',
          createdAt: now,
        });
        const [payment] = await tx
          .update(payments)
          .set({ status: 'uncollected', updatedAt: now })
          .where(and(eq(payments.restaurantOrderId, order.id), eq(payments.status, 'unpaid')))
          .returning();
        if (payment) {
          await enqueueEvent(tx, {
            aggregate: 'payment',
            aggregateId: payment.id,
            eventType: PAYMENT_EVENTS.uncollected,
            payload: { paymentId: payment.id, orderId: order.id, restaurantId: order.restaurantId },
          });
        }
        if (order.cancelReason && NO_SHOW_REASONS.includes(order.cancelReason)) {
          await countNoShow(tx, order);
        }
        await enqueueEvent(tx, {
          aggregate: 'restaurant_order',
          aggregateId: order.id,
          eventType: ORDER_EVENTS.updated,
          payload: orderEventPayload(closed!, order.status),
        });
        return closed!;
      });
    },
  };
}

async function countNoShow(tx: DbOrTx, order: RestaurantOrder) {
  const [checkout] = await tx
    .select({ customerId: checkouts.customerId })
    .from(checkouts)
    .where(eq(checkouts.id, order.checkoutId))
    .limit(1);
  if (!checkout?.customerId) return;
  await tx
    .update(customers)
    .set({ noShowCount: sql`${customers.noShowCount} + 1` })
    .where(eq(customers.userId, checkout.customerId));
}

export type DeliveryService = ReturnType<typeof createDeliveryService>;

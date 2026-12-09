import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  sql,
  type SQL,
} from 'drizzle-orm';
import type { Db } from '../config/db.js';
import { ACTIVE_ASSIGNMENT_STATUSES } from '../config/delivery.js';
import { PAYMENT_EVENTS, SHIFT_AUTO_END_HOURS } from '../config/payments.js';
import {
  deliveryAssignments,
  driverShifts,
  paymentTransactions,
  refunds,
  type DriverShift,
  type Refund,
} from '../models/delivery.js';
import {
  isOnlineMethod,
  payments,
  restaurantOrders,
  visibleToRestaurant,
  type Payment,
} from '../models/orders.js';
import { users } from '../models/users.js';
import type { DbOrTx } from '../repositories/users.repository.js';
import { Errors } from '../utils/errors.js';
import { addDays, copenhagenToUtc, toCopenhagenParts } from '../utils/time.js';
import {
  markPaidCollections,
  type AdjustmentBody,
  type MarkPaidBody,
  type ReconcileBody,
  type RefundBody,
  type ShiftsQuery,
  type SummaryQuery,
} from '../validators/payment.validators.js';
import { recordAudit, type AuditContext } from './audit.service.js';
import type { RefundInput } from './online-payment.service.js';
import { OrderErrors, type StaffContext } from './order.service.js';
import { enqueueEvent } from './outbox.service.js';
import { PaymentErrors, recordCollection } from './payment-collect.js';

/*
 * Payments (F17): who owes what to which restaurant. Collections at the door (F16) or the counter
 * mark a payment paid; refunds are records of money the restaurant returned itself; driver cash
 * is reconciled per shift. The platform never holds restaurant funds, and no customer request
 * can make a payment paid.
 */

export { PaymentErrors } from './payment-collect.js';

const COD_METHODS: readonly string[] = ['pay_on_delivery', 'pay_at_pickup'];
const REFUNDABLE: readonly string[] = ['paid', 'partially_refunded'];

/** A shift with the driver's name and its cash and terminal totals (live until reconciled). */
export interface ShiftSummary {
  shift: DriverShift;
  driverName: string | null;
  cashOre: number;
  terminalOre: number;
  collections: number;
  adjustmentsOre: number;
}

export interface ShiftTransaction {
  id: string;
  type: string;
  amountOre: number;
  terminalRef: string | null;
  reason: string | null;
  orderId: string | null;
  orderNumber: string | null;
  recordedBy: string | null;
  createdAt: Date;
}

export interface ShiftDetail extends ShiftSummary {
  transactions: ShiftTransaction[];
}

export interface PaymentSummary {
  from: string;
  to: string;
  orders: number;
  byStatus: Record<string, { count: number; amountDueOre: number; amountPaidOre: number }>;
  paidOre: number;
  refundedOre: number;
  netOre: number;
  outstandingOre: number;
  uncollectedOre: number;
  collected: { cashOre: number; terminalOre: number; totalOre: number };
  tipsOre: number;
  shortOre: number;
  needsReview: number;
  commissionOre: number;
}

const today = (now: Date) => toCopenhagenParts(now).date;

/** Orders placed between two Copenhagen dates (inclusive). One date: that day; none: today. */
function orderRange(restaurantId: string, query: SummaryQuery, now: Date) {
  const from = query.from ?? query.to ?? today(now);
  const to = query.to ?? query.from ?? today(now);
  const start = copenhagenToUtc(from, 0);
  const end = copenhagenToUtc(addDays(to, 1), 0);
  const inRange = sql`o.restaurant_id = ${restaurantId}
    and o.created_at >= ${start.toISOString()}::timestamptz
    and o.created_at < ${end.toISOString()}::timestamptz
    and o.status not in ('awaiting_payment', 'payment_expired')`;
  return { from, to, inRange };
}

/** One order's payment for the accountant's export (F17 production checklist). */
export interface ExportRow {
  createdAt: Date;
  orderNumber: string;
  fulfilment: string;
  method: string;
  status: string;
  amountDueOre: number;
  amountPaidOre: number;
  amountRefundedOre: number;
  cashOre: number;
  terminalOre: number;
  differenceOre: number | null;
  needsReview: boolean;
  terminalRefs: string | null;
  paidAt: Date | null;
}

async function lockOrderWithPayment(tx: DbOrTx, restaurantId: string, orderId: string) {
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
    .limit(1)
    .for('update');
  if (!order) throw OrderErrors.notFound();
  const [payment] = await tx
    .select()
    .from(payments)
    .where(eq(payments.restaurantOrderId, order.id))
    .limit(1)
    .for('update');
  if (!payment) throw PaymentErrors.stateConflict('none', 'This order has no payment');
  return { order, payment };
}

const sumOf = (type: string) =>
  sql<number>`coalesce((select sum(t.amount_ore) from payment_transactions t
    where t.shift_id = ${driverShifts.id} and t.type = ${type}), 0)::int`;

/**
 * Forgotten shifts (F17 §9): the worker ends shifts open longer than SHIFT_AUTO_END_HOURS and
 * flags them for the manager. Deliveries still held keep their shift.
 */
export async function runShiftAutoEnd(db: Db, now = new Date()) {
  const cutoff = new Date(now.getTime() - SHIFT_AUTO_END_HOURS * 3_600_000);
  const rows = await db
    .update(driverShifts)
    .set({ endedAt: now, endedBy: 'auto', needsReview: true })
    .where(and(isNull(driverShifts.endedAt), lt(driverShifts.startedAt, cutoff)))
    .returning({ id: driverShifts.id });
  return rows.length;
}

export function createPaymentService({
  db,
  online,
}: {
  db: Db;
  /** F25: refunds of online-paid orders go through the PSP. */
  online?: { refund(input: RefundInput): Promise<Refund | null> };
}) {
  async function shiftSummaries(where: SQL | undefined, limit = 200): Promise<ShiftSummary[]> {
    const rows = await db
      .select({
        shift: driverShifts,
        firstName: users.firstName,
        lastName: users.lastName,
        cashOre: sumOf('cash_collection'),
        terminalOre: sumOf('terminal_collection'),
        adjustmentsOre: sumOf('adjustment'),
        collections: sql<number>`(select count(*) from payment_transactions t
          where t.shift_id = ${driverShifts.id}
            and t.type in ('cash_collection', 'terminal_collection'))::int`,
      })
      .from(driverShifts)
      .leftJoin(users, eq(users.id, driverShifts.driverUserId))
      .where(where)
      .orderBy(desc(driverShifts.startedAt))
      .limit(limit);
    return rows.map((r) => ({
      shift: r.shift,
      driverName: [r.firstName, r.lastName].filter(Boolean).join(' ') || null,
      cashOre: Number(r.cashOre),
      terminalOre: Number(r.terminalOre),
      adjustmentsOre: Number(r.adjustmentsOre),
      collections: Number(r.collections),
    }));
  }

  async function shiftDetail(restaurantId: string, shiftId: string): Promise<ShiftDetail> {
    const [summary] = await shiftSummaries(
      and(eq(driverShifts.id, shiftId), eq(driverShifts.restaurantId, restaurantId)),
      1,
    );
    if (!summary) throw Errors.notFound('Shift');
    const transactions = await db
      .select({
        id: paymentTransactions.id,
        type: paymentTransactions.type,
        amountOre: paymentTransactions.amountOre,
        terminalRef: paymentTransactions.terminalRef,
        reason: paymentTransactions.reason,
        orderId: restaurantOrders.id,
        orderNumber: restaurantOrders.orderNumber,
        recordedBy: paymentTransactions.recordedBy,
        createdAt: paymentTransactions.createdAt,
      })
      .from(paymentTransactions)
      .leftJoin(payments, eq(payments.id, paymentTransactions.paymentId))
      .leftJoin(restaurantOrders, eq(restaurantOrders.id, payments.restaurantOrderId))
      .where(eq(paymentTransactions.shiftId, shiftId))
      .orderBy(asc(paymentTransactions.createdAt));
    return { ...summary, transactions };
  }

  async function lockShift(tx: DbOrTx, restaurantId: string, shiftId: string) {
    const [shift] = await tx
      .select()
      .from(driverShifts)
      .where(and(eq(driverShifts.id, shiftId), eq(driverShifts.restaurantId, restaurantId)))
      .limit(1)
      .for('update');
    if (!shift) throw Errors.notFound('Shift');
    return shift;
  }

  return {
    /**
     * Paid at the counter (F17 §3): pickup orders by a cashier; delivery orders only as a
     * manager's correction when no driver holds them (e.g. a failed delivery paid later).
     */
    async markPaid(
      ctx: StaffContext,
      orderId: string,
      body: MarkPaidBody,
      audit: AuditContext,
      now = new Date(),
    ): Promise<Payment> {
      return db.transaction(async (tx) => {
        const { order, payment } = await lockOrderWithPayment(tx, ctx.restaurantId, orderId);
        if (!COD_METHODS.includes(payment.method)) {
          throw PaymentErrors.stateConflict(
            payment.status,
            'Online payments are confirmed by the payment provider',
          );
        }
        if (order.fulfilment === 'delivery') {
          if (!ctx.can('payment.manage')) throw OrderErrors.forbidden('payment.manage');
          const [held] = await tx
            .select({ id: deliveryAssignments.id })
            .from(deliveryAssignments)
            .where(
              and(
                eq(deliveryAssignments.restaurantOrderId, order.id),
                inArray(deliveryAssignments.status, [...ACTIVE_ASSIGNMENT_STATUSES]),
              ),
            )
            .limit(1);
          if (held) {
            throw PaymentErrors.stateConflict(
              payment.status,
              'A driver has this order; they record the payment on delivery',
            );
          }
        }
        if (order.status === 'placed') {
          throw PaymentErrors.stateConflict(payment.status, 'Accept the order first');
        }
        const collections = markPaidCollections(body);
        const updated = await recordCollection(tx, {
          payment,
          collections,
          confirmedBy: 'cashier',
          recordedBy: ctx.userId,
          now,
        });
        await recordAudit(tx, audit, {
          action: 'payment.marked_paid',
          entity: 'payment',
          entityId: payment.id,
          restaurantId: ctx.restaurantId,
          before: { status: payment.status, amountPaidOre: payment.amountPaidOre },
          after: { status: updated.status, amountPaidOre: updated.amountPaidOre },
          metadata: { orderId: order.id, orderNumber: order.orderNumber, collections },
        });
        return updated;
      });
    },

    /**
     * An offline refund (F17 MVP): a record that the restaurant paid the customer back itself.
     * Never more than paid minus refunded so far.
     */
    async refund(
      ctx: StaffContext,
      orderId: string,
      body: RefundBody,
      audit: AuditContext,
      now = new Date(),
    ): Promise<Refund> {
      // F25: an online-paid order is refunded through the PSP (same limits, same records).
      const [method] = await db
        .select({ method: payments.method })
        .from(payments)
        .where(
          and(eq(payments.restaurantOrderId, orderId), eq(payments.restaurantId, ctx.restaurantId)),
        )
        .limit(1);
      if (method && isOnlineMethod(method.method) && online) {
        return (await online.refund({
          orderId,
          restaurantId: ctx.restaurantId,
          amountOre: body.amountOre,
          reason: body.reason,
          audit: { ...audit, actorUserId: ctx.userId },
          now,
        }))!;
      }
      return db.transaction(async (tx) => {
        const { order, payment } = await lockOrderWithPayment(tx, ctx.restaurantId, orderId);
        if (!REFUNDABLE.includes(payment.status)) {
          throw PaymentErrors.stateConflict(payment.status, 'Only a paid order can be refunded');
        }
        const refundable = payment.amountPaidOre - payment.amountRefundedOre;
        if (body.amountOre > refundable) throw PaymentErrors.refundExceedsPaid(refundable);
        const [refund] = await tx
          .insert(refunds)
          .values({
            paymentId: payment.id,
            restaurantOrderId: order.id,
            restaurantId: ctx.restaurantId,
            amountOre: body.amountOre,
            reason: body.reason,
            method: body.method ?? null,
            recordedBy: ctx.userId,
            createdAt: now,
          })
          .returning();
        await tx.insert(paymentTransactions).values({
          paymentId: payment.id,
          restaurantId: ctx.restaurantId,
          type: 'refund_offline',
          amountOre: -body.amountOre,
          reason: body.reason,
          recordedBy: ctx.userId,
          createdAt: now,
        });
        const total = payment.amountRefundedOre + body.amountOre;
        const status = total === payment.amountPaidOre ? 'refunded' : 'partially_refunded';
        await tx
          .update(payments)
          .set({ amountRefundedOre: total, status, updatedAt: now })
          .where(eq(payments.id, payment.id));
        await enqueueEvent(tx, {
          aggregate: 'payment',
          aggregateId: payment.id,
          eventType: PAYMENT_EVENTS.refundRecorded,
          payload: {
            refundId: refund!.id,
            paymentId: payment.id,
            orderId: order.id,
            restaurantId: ctx.restaurantId,
            amountOre: body.amountOre,
            totalRefundedOre: total,
            status,
          },
        });
        await recordAudit(tx, audit, {
          action: 'payment.refunded',
          entity: 'payment',
          entityId: payment.id,
          restaurantId: ctx.restaurantId,
          before: { status: payment.status, amountRefundedOre: payment.amountRefundedOre },
          after: { status, amountRefundedOre: total },
          reason: body.reason,
          metadata: { orderId: order.id, refundId: refund!.id, amountOre: body.amountOre },
        });
        return refund!;
      });
    },

    // ---------- driver cash (shifts) ----------

    /** Shifts of a day (default today), or every open / to-reconcile shift. */
    /**
     * F30 B: the refund this staff member recorded on the order since `since` (the idempotency
     * record's time), to rebuild a lost response after a crash.
     */
    async refundRecordedSince(
      restaurantId: string,
      orderId: string,
      userId: string,
      since: Date,
    ): Promise<Refund | null> {
      const [row] = await db
        .select()
        .from(refunds)
        .where(
          and(
            eq(refunds.restaurantId, restaurantId),
            eq(refunds.restaurantOrderId, orderId),
            eq(refunds.recordedBy, userId),
            gte(refunds.createdAt, new Date(since.getTime() - 1000)),
          ),
        )
        .orderBy(desc(refunds.createdAt))
        .limit(1);
      return row ?? null;
    },

    async listShifts(restaurantId: string, query: ShiftsQuery, now = new Date()) {
      const date = query.date ?? today(now);
      const day = and(
        gte(driverShifts.startedAt, copenhagenToUtc(date, 0)),
        lt(driverShifts.startedAt, copenhagenToUtc(addDays(date, 1), 0)),
      );
      const filter = {
        all: day,
        open: isNull(driverShifts.endedAt),
        to_reconcile: and(isNotNull(driverShifts.endedAt), isNull(driverShifts.reconciledAt)),
        reconciled: and(day, isNotNull(driverShifts.reconciledAt)),
      }[query.status];
      return shiftSummaries(and(eq(driverShifts.restaurantId, restaurantId), filter));
    },

    getShift: shiftDetail,

    /**
     * End-of-shift cash count: expected = the shift's cash collections; the difference is stored
     * and the shift is locked. Later corrections are owner adjustments.
     */
    async reconcile(
      ctx: StaffContext,
      shiftId: string,
      body: ReconcileBody,
      audit: AuditContext,
      now = new Date(),
    ) {
      await db.transaction(async (tx) => {
        const shift = await lockShift(tx, ctx.restaurantId, shiftId);
        if (!shift.endedAt) throw PaymentErrors.shiftOpen();
        if (shift.reconciledAt) throw PaymentErrors.shiftLocked();
        const [row] = await tx
          .select({ cash: sql<number>`coalesce(sum(${paymentTransactions.amountOre}), 0)::int` })
          .from(paymentTransactions)
          .where(
            and(
              eq(paymentTransactions.shiftId, shift.id),
              eq(paymentTransactions.type, 'cash_collection'),
            ),
          );
        const expected = Number(row?.cash ?? 0);
        const difference = body.handedInCashOre - expected;
        await tx
          .update(driverShifts)
          .set({
            expectedCashOre: expected,
            handedInCashOre: body.handedInCashOre,
            differenceOre: difference,
            reconciliationNote: body.note ?? null,
            reconciledBy: ctx.userId,
            reconciledAt: now,
            needsReview: difference !== 0,
          })
          .where(eq(driverShifts.id, shift.id));
        await recordAudit(tx, audit, {
          action: 'shift.reconciled',
          entity: 'driver_shift',
          entityId: shift.id,
          restaurantId: ctx.restaurantId,
          after: {
            expectedCashOre: expected,
            handedInCashOre: body.handedInCashOre,
            differenceOre: difference,
          },
          reason: body.note ?? null,
          metadata: { driverUserId: shift.driverUserId },
        });
      });
      return shiftDetail(ctx.restaurantId, shiftId);
    },

    /** Owner correction of a reconciled shift (e.g. the missing 100 kr turned up). */
    async adjust(
      ctx: StaffContext,
      shiftId: string,
      body: AdjustmentBody,
      audit: AuditContext,
      now = new Date(),
    ) {
      await db.transaction(async (tx) => {
        const shift = await lockShift(tx, ctx.restaurantId, shiftId);
        if (!shift.reconciledAt) throw PaymentErrors.shiftNotReconciled();
        await tx.insert(paymentTransactions).values({
          paymentId: null,
          restaurantId: ctx.restaurantId,
          type: 'adjustment',
          amountOre: body.amountOre,
          shiftId: shift.id,
          reason: body.reason,
          recordedBy: ctx.userId,
          createdAt: now,
        });
        await recordAudit(tx, audit, {
          action: 'shift.adjusted',
          entity: 'driver_shift',
          entityId: shift.id,
          restaurantId: ctx.restaurantId,
          reason: body.reason,
          metadata: { amountOre: body.amountOre, driverUserId: shift.driverUserId },
        });
      });
      return shiftDetail(ctx.restaurantId, shiftId);
    },

    // ---------- summary and export ----------

    /** Every order's payment in the range, oldest first (for the CSV export). */
    async exportRows(restaurantId: string, query: SummaryQuery, now = new Date()) {
      const { from, to, inRange } = orderRange(restaurantId, query, now);
      const rows = await db.execute<{
        created_at: Date;
        order_number: string;
        fulfilment: string;
        method: string;
        status: string;
        due: number;
        paid: number;
        refunded: number;
        cash: number;
        terminal: number;
        difference: number | null;
        needs_review: boolean;
        terminal_refs: string | null;
        paid_at: Date | null;
      }>(sql`
        select o.created_at, o.order_number, o.fulfilment, p.method, p.status,
               p.amount_due_ore as due, p.amount_paid_ore as paid,
               p.amount_refunded_ore as refunded,
               coalesce((select sum(t.amount_ore) from payment_transactions t
                 where t.payment_id = p.id and t.type = 'cash_collection'), 0)::int as cash,
               coalesce((select sum(t.amount_ore) from payment_transactions t
                 where t.payment_id = p.id and t.type = 'terminal_collection'), 0)::int as terminal,
               p.collection_difference_ore as difference, p.needs_review,
               (select string_agg(t.terminal_ref, ', ' order by t.created_at)
                  from payment_transactions t
                 where t.payment_id = p.id and t.terminal_ref is not null) as terminal_refs,
               p.paid_at
        from payments p join restaurant_orders o on o.id = p.restaurant_order_id
        where ${inRange}
        order by o.created_at, o.order_number`);
      const items: ExportRow[] = rows.rows.map((r) => ({
        createdAt: new Date(r.created_at),
        orderNumber: r.order_number,
        fulfilment: r.fulfilment,
        method: r.method,
        status: r.status,
        amountDueOre: Number(r.due),
        amountPaidOre: Number(r.paid),
        amountRefundedOre: Number(r.refunded),
        cashOre: Number(r.cash),
        terminalOre: Number(r.terminal),
        differenceOre: r.difference === null ? null : Number(r.difference),
        needsReview: r.needs_review,
        terminalRefs: r.terminal_refs,
        paidAt: r.paid_at ? new Date(r.paid_at) : null,
      }));
      return { from, to, items };
    },

    /** Paid, unpaid, uncollected and refunded amounts of the orders placed in a date range. */
    async summary(
      restaurantId: string,
      query: SummaryQuery,
      now = new Date(),
    ): Promise<PaymentSummary> {
      const { from, to, inRange } = orderRange(restaurantId, query, now);
      const [byStatus, collected] = await Promise.all([
        db.execute<{
          status: string;
          n: number;
          due: number;
          paid: number;
          refunded: number;
          tips: number;
          short: number;
          review: number;
          commission: number;
        }>(sql`
          select p.status, count(*)::int as n,
                 coalesce(sum(p.amount_due_ore), 0)::int as due,
                 coalesce(sum(p.amount_paid_ore), 0)::int as paid,
                 coalesce(sum(p.amount_refunded_ore), 0)::int as refunded,
                 coalesce(sum(greatest(coalesce(p.collection_difference_ore, 0), 0)), 0)::int as tips,
                 coalesce(sum(least(coalesce(p.collection_difference_ore, 0), 0)), 0)::int as short,
                 (count(*) filter (where p.needs_review))::int as review,
                 coalesce(sum(o.marketplace_commission_ore), 0)::int as commission
          from payments p join restaurant_orders o on o.id = p.restaurant_order_id
          where ${inRange}
          group by p.status`),
        db.execute<{ type: string; total: number }>(sql`
          select t.type, coalesce(sum(t.amount_ore), 0)::int as total
          from payment_transactions t
          join payments p on p.id = t.payment_id
          join restaurant_orders o on o.id = p.restaurant_order_id
          where ${inRange}
          group by t.type`),
      ]);
      const out: PaymentSummary = {
        from,
        to,
        orders: 0,
        byStatus: {},
        paidOre: 0,
        refundedOre: 0,
        netOre: 0,
        outstandingOre: 0,
        uncollectedOre: 0,
        collected: { cashOre: 0, terminalOre: 0, totalOre: 0 },
        tipsOre: 0,
        shortOre: 0,
        needsReview: 0,
        commissionOre: 0,
      };
      for (const r of byStatus.rows) {
        const n = Number(r.n);
        const due = Number(r.due);
        out.orders += n;
        out.byStatus[r.status] = { count: n, amountDueOre: due, amountPaidOre: Number(r.paid) };
        out.paidOre += Number(r.paid);
        out.refundedOre += Number(r.refunded);
        out.tipsOre += Number(r.tips);
        out.shortOre += Number(r.short);
        out.needsReview += Number(r.review);
        out.commissionOre += Number(r.commission);
        if (r.status === 'unpaid') out.outstandingOre += due;
        if (r.status === 'uncollected') out.uncollectedOre += due;
      }
      out.netOre = out.paidOre - out.refundedOre;
      for (const r of collected.rows) {
        if (r.type === 'cash_collection') out.collected.cashOre = Number(r.total);
        if (r.type === 'terminal_collection') out.collected.terminalOre = Number(r.total);
      }
      out.collected.totalOre = out.collected.cashOre + out.collected.terminalOre;
      return out;
    },
  };
}

export type PaymentService = ReturnType<typeof createPaymentService>;

import { releaseCouponUse } from './coupon.service.js';
import { and, asc, eq, gte, inArray, isNotNull, isNull, lt, lte, sql } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import type { Db } from '../config/db.js';
import { logger } from '../config/logger.js';
import {
  ONLINE_ENABLED_SETTING,
  ONLINE_PAYMENT_EVENTS,
  PAYMENT_EXPIRY_GRACE_MINUTES,
  PAYMENT_SESSION_MINUTES,
  RECONCILE_HOUR,
  RECONCILE_LOOKBACK_HOURS,
} from '../config/online-payments.js';
import { PAYMENT_EVENTS } from '../config/payments.js';
import {
  PaymentProviderError,
  type OnlineMethod,
  type PaymentEvent,
  type PaymentProvider,
  type PaymentProviders,
} from '../integrations/payments/payment-provider.js';
import { paymentTransactions, refunds, type Refund } from '../models/delivery.js';
import {
  paymentAccounts,
  paymentSessions,
  webhookEvents,
  type PaymentAccount,
  type PaymentSession,
} from '../models/online-payments.js';
import {
  checkouts,
  isOnlineMethod,
  orderChanges,
  orderStatusHistory,
  payments,
  restaurantOrders,
  visibleToRestaurant,
  type Payment,
  type RestaurantOrder,
} from '../models/orders.js';
import type { DbOrTx } from '../repositories/users.repository.js';
import { AppError, Errors, getPgErrorCode } from '../utils/errors.js';
import { toCopenhagenParts } from '../utils/time.js';
import { recordAudit, type AuditContext } from './audit.service.js';
import { ORDER_EVENTS } from './checkout.service.js';
import { orderEventPayload } from './order-read.js';
import { enqueueEvent } from './outbox.service.js';
import { PaymentErrors } from './payment-collect.js';
import { getSetting } from './settings.service.js';

/*
 * Online payments (F25). A checkout's online orders wait in `awaiting_payment`, invisible to the
 * restaurant, until the PSP's signed webhook says their charge succeeded; then they are released
 * exactly like a cash order at placement. Unpaid after 30 minutes → `payment_expired`. Each
 * restaurant order is its own charge on the restaurant's own account (merchant of record), so a
 * refund only ever touches one restaurant's money. The platform holds no funds and takes no fee.
 */

export const OnlinePaymentErrors = {
  unavailable: (restaurantId?: string) =>
    new AppError(
      'ONLINE_PAYMENT_UNAVAILABLE',
      409,
      restaurantId
        ? 'This restaurant does not take online payments; choose pay on delivery or at pickup'
        : 'Online payments are not available',
      restaurantId ? { restaurantId } : {},
    ),
  provider: () =>
    new AppError(
      'PAYMENT_PROVIDER_ERROR',
      502,
      'The payment provider could not be reached; try again shortly',
    ),
  webhookInvalid: () =>
    new AppError('WEBHOOK_INVALID', 400, 'The webhook signature or body is not valid'),
  notOnline: () => new AppError('PAYMENT_NOT_ONLINE', 409, 'This order was not paid online', {}),
};

const PAID_LIKE: readonly string[] = ['paid', 'partially_refunded', 'refunded'];
const REFUNDABLE: readonly string[] = ['paid', 'partially_refunded'];
const SYSTEM_AUDIT: AuditContext = { actorUserId: null, actorRole: 'system' };

const METHOD_OF: Record<string, OnlineMethod> = {
  online_card: 'card',
  online_mobilepay: 'mobilepay',
};

// ---------- availability ----------

/** Platform switch on and a provider configured: online methods can be offered at all. */
export async function onlinePaymentsOn(db: DbOrTx, providers: PaymentProviders) {
  return !!providers.primary && (await getSetting(db, ONLINE_ENABLED_SETTING)) === 1;
}

/** The restaurants (of these) that take online payments right now. */
export async function onlineRestaurants(
  db: DbOrTx,
  providers: PaymentProviders,
  restaurantIds: string[],
): Promise<Set<string>> {
  const provider = providers.primary;
  if (!restaurantIds.length || !provider || !(await onlinePaymentsOn(db, providers))) {
    return new Set();
  }
  const rows = await db
    .select({ restaurantId: paymentAccounts.restaurantId })
    .from(paymentAccounts)
    .where(
      and(
        inArray(paymentAccounts.restaurantId, restaurantIds),
        eq(paymentAccounts.provider, provider.name),
        eq(paymentAccounts.chargesEnabled, true),
      ),
    );
  return new Set(rows.map((r) => r.restaurantId));
}

// ---------- order release and failure (inside a transaction) ----------

async function lockPayment(tx: DbOrTx, where: ReturnType<typeof and>) {
  const [row] = await tx.select().from(payments).where(where).limit(1).for('update');
  return row ?? null;
}

async function lockOrderRow(tx: DbOrTx, orderId: string) {
  const [row] = await tx
    .select()
    .from(restaurantOrders)
    .where(eq(restaurantOrders.id, orderId))
    .limit(1)
    .for('update');
  return row!;
}

async function moveOrder(
  tx: DbOrTx,
  order: RestaurantOrder,
  to: 'placed' | 'payment_expired',
  reason: string | null,
  now: Date,
): Promise<RestaurantOrder> {
  const [updated] = await tx
    .update(restaurantOrders)
    .set(
      to === 'placed'
        ? {
            status: 'placed',
            // ASAP orders reach the restaurant now; scheduled ones at their alarm (F14).
            releasedAt: order.scheduledFor ? null : now,
            version: sql`${restaurantOrders.version} + 1`,
            updatedAt: now,
          }
        : {
            status: 'payment_expired',
            closedAt: now,
            cancelReason: reason,
            version: sql`${restaurantOrders.version} + 1`,
            updatedAt: now,
          },
    )
    .where(eq(restaurantOrders.id, order.id))
    .returning();
  // F27 (D17): an unpaid online order gives its coupon use back.
  if (to === 'payment_expired') await releaseCouponUse(tx, order.id, now);
  await tx.insert(orderStatusHistory).values({
    restaurantOrderId: order.id,
    fromStatus: order.status,
    toStatus: to,
    actorUserId: null,
    actorRole: 'system',
    reason: to === 'placed' ? 'payment_verified' : reason,
    createdAt: now,
  });
  return updated!;
}

/** All charges of a session decided: the session is closed. */
async function settleSession(
  tx: DbOrTx,
  sessionId: string | null,
  now: Date,
  unpaid: 'failed' | 'expired' = 'failed',
) {
  if (!sessionId) return;
  const rows = await tx
    .select({ status: payments.status })
    .from(payments)
    .where(eq(payments.paymentSessionId, sessionId));
  if (rows.some((r) => r.status === 'pending')) return;
  const status = rows.some((r) => PAID_LIKE.includes(r.status)) ? 'completed' : unpaid;
  await tx
    .update(paymentSessions)
    .set({ status, updatedAt: now })
    .where(and(eq(paymentSessions.id, sessionId), eq(paymentSessions.status, 'open')));
}

type PaidOutcome = 'released' | 'late' | 'duplicate' | 'amount_mismatch';

/**
 * A verified successful charge. The order is released to the restaurant (`order.placed`); the
 * customer's confirmation goes out once per checkout. Money for an order that already expired is
 * recorded and refunded at once (`payment.late_paid`).
 */
async function markPaid(
  tx: DbOrTx,
  payment: Payment,
  amountOre: number | null,
  now: Date,
): Promise<PaidOutcome> {
  if (PAID_LIKE.includes(payment.status)) return 'duplicate';
  if (amountOre !== null && amountOre !== payment.amountDueOre) {
    await tx
      .update(payments)
      .set({ needsReview: true, updatedAt: now })
      .where(eq(payments.id, payment.id));
    logger.error(
      { paymentId: payment.id, amountOre, dueOre: payment.amountDueOre },
      'Online payment amount differs from the order total',
    );
    return 'amount_mismatch';
  }
  const late = payment.status !== 'pending';
  await tx
    .update(payments)
    .set({
      status: 'paid',
      amountPaidOre: payment.amountDueOre,
      paidConfirmedBy: 'webhook',
      collectionMethod: 'prepaid',
      paidAt: now,
      updatedAt: now,
    })
    .where(eq(payments.id, payment.id));
  await tx.insert(paymentTransactions).values({
    paymentId: payment.id,
    restaurantId: payment.restaurantId,
    type: 'online_payment',
    amountOre: payment.amountDueOre,
    createdAt: now,
  });
  await enqueueEvent(tx, {
    aggregate: 'payment',
    aggregateId: payment.id,
    eventType: PAYMENT_EVENTS.paid,
    payload: {
      paymentId: payment.id,
      orderId: payment.restaurantOrderId,
      restaurantId: payment.restaurantId,
      method: payment.method,
      amountDueOre: payment.amountDueOre,
      collectedOre: payment.amountDueOre,
      differenceOre: 0,
      needsReview: false,
      confirmedBy: 'webhook',
    },
  });
  if (late) {
    await enqueueEvent(tx, {
      aggregate: 'payment',
      aggregateId: payment.id,
      eventType: ONLINE_PAYMENT_EVENTS.latePaid,
      payload: { paymentId: payment.id, orderId: payment.restaurantOrderId },
    });
    return 'late';
  }

  const order = await lockOrderRow(tx, payment.restaurantOrderId);
  if (order.status === 'awaiting_payment') {
    const released = await moveOrder(tx, order, 'placed', null, now);
    await enqueueEvent(tx, {
      aggregate: 'restaurant_order',
      aggregateId: order.id,
      eventType: ORDER_EVENTS.placed,
      payload: orderEventPayload(released, null),
    });
  }
  if (payment.paymentSessionId) {
    const [first] = await tx
      .update(paymentSessions)
      .set({ confirmedAt: now, updatedAt: now })
      .where(
        and(eq(paymentSessions.id, payment.paymentSessionId), isNull(paymentSessions.confirmedAt)),
      )
      .returning({ checkoutId: paymentSessions.checkoutId });
    const prior =
      first &&
      (await tx
        .select({ id: paymentSessions.id })
        .from(paymentSessions)
        .where(
          and(
            eq(paymentSessions.checkoutId, first.checkoutId),
            isNotNull(paymentSessions.confirmedAt),
            sql`${paymentSessions.id} <> ${payment.paymentSessionId}`,
          ),
        )
        .limit(1));
    if (first && !prior?.length) {
      const orders = await tx
        .select({ id: restaurantOrders.id, customerId: restaurantOrders.customerId })
        .from(restaurantOrders)
        .where(eq(restaurantOrders.checkoutId, first.checkoutId));
      await enqueueEvent(tx, {
        aggregate: 'checkout',
        aggregateId: first.checkoutId,
        eventType: ORDER_EVENTS.checkoutPlaced,
        payload: {
          checkoutId: first.checkoutId,
          orderIds: orders.map((o) => o.id),
          customerId: orders[0]?.customerId ?? null,
        },
      });
    }
  }
  await settleSession(tx, payment.paymentSessionId, now);
  return 'released';
}

/** A charge failed or its session expired: the order closes as `payment_expired`. */
async function failPayment(
  tx: DbOrTx,
  payment: Payment,
  reason: 'payment_failed' | 'payment_timeout',
  now: Date,
): Promise<boolean> {
  if (payment.status !== 'pending') return false;
  await tx
    .update(payments)
    .set({ status: reason === 'payment_failed' ? 'failed' : 'cancelled', updatedAt: now })
    .where(eq(payments.id, payment.id));
  const order = await lockOrderRow(tx, payment.restaurantOrderId);
  if (order.status === 'awaiting_payment') {
    await moveOrder(tx, order, 'payment_expired', reason, now);
    await enqueueEvent(tx, {
      aggregate: 'restaurant_order',
      aggregateId: order.id,
      eventType: ONLINE_PAYMENT_EVENTS.failed,
      payload: { orderId: order.id, checkoutId: order.checkoutId, reason },
    });
  }
  await settleSession(
    tx,
    payment.paymentSessionId,
    now,
    reason === 'payment_timeout' ? 'expired' : 'failed',
  );
  return true;
}

// ---------- refunds ----------

export interface RefundInput {
  orderId: string;
  /** Staff refunds are limited to their restaurant (and orders it can see). */
  restaurantId?: string;
  /** `rest`: everything paid and not yet refunded (automatic refunds). */
  amountOre: number | 'rest';
  reason: string;
  audit: AuditContext;
  now?: Date;
  /** F34: the order change this refund is for; it is paid out once. */
  changeId?: string;
}

/**
 * A refund through the PSP, never more than paid minus refunded. The idempotency key follows from
 * the payment's state, so a retry after a crash gets the PSP's same refund back and records it
 * once. Returns null when nothing is left to refund (`rest`).
 */
export async function refundOnline(
  db: Db,
  providers: PaymentProviders,
  input: RefundInput,
): Promise<Refund | null> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const [order] = await tx
      .select()
      .from(restaurantOrders)
      .where(
        and(
          eq(restaurantOrders.id, input.orderId),
          input.restaurantId
            ? and(eq(restaurantOrders.restaurantId, input.restaurantId), visibleToRestaurant())
            : undefined,
        ),
      )
      .limit(1)
      .for('update');
    if (!order) throw Errors.notFound('Order');
    const payment = await lockPayment(tx, eq(payments.restaurantOrderId, order.id));
    if (!payment || !isOnlineMethod(payment.method) || !payment.providerPaymentId) {
      throw OnlinePaymentErrors.notOnline();
    }
    const refundable = payment.amountPaidOre - payment.amountRefundedOre;
    const settleChange = () =>
      tx
        .update(orderChanges)
        .set({ refundedAt: now })
        .where(and(eq(orderChanges.id, input.changeId!), isNull(orderChanges.refundedAt)))
        .returning({ refundOre: orderChanges.refundOre });
    let wanted = input.amountOre;
    if (input.changeId) {
      const [change] = await settleChange();
      // Done before, or the whole order was refunded meanwhile (then the change is settled too).
      if (!change || refundable <= 0) return null;
      wanted = Math.min(change.refundOre, refundable);
    }
    if (input.amountOre === 'rest' && refundable <= 0) return null;
    if (!REFUNDABLE.includes(payment.status)) {
      throw PaymentErrors.stateConflict(payment.status, 'Only a paid order can be refunded');
    }
    const amountOre = wanted === 'rest' ? refundable : wanted;
    if (amountOre > refundable) throw PaymentErrors.refundExceedsPaid(refundable);
    const provider = providers.get(payment.provider ?? '');
    if (!provider) throw OnlinePaymentErrors.provider();

    let providerRefundId: string;
    try {
      ({ providerRefundId } = await provider.refund({
        providerPaymentId: payment.providerPaymentId,
        accountId: payment.providerAccountId ?? '',
        amountOre,
        idempotencyKey: `refund:${payment.id}:${payment.amountRefundedOre}:${amountOre}`,
      }));
    } catch (err) {
      if (err instanceof PaymentProviderError) {
        logger.warn({ err, paymentId: payment.id }, 'Online refund failed at the provider');
        throw OnlinePaymentErrors.provider();
      }
      throw err;
    }
    return recordProviderRefund(tx, order, payment, {
      amountOre,
      providerRefundId,
      reason: input.reason,
      audit: input.audit,
      now,
    });
  });
}

/** F34: the worker pays back what an order change took off an online-paid order, once. */
export async function refundOrderChange(
  db: Db,
  providers: PaymentProviders,
  changeId: string,
  now = new Date(),
) {
  const [change] = await db
    .select()
    .from(orderChanges)
    .where(eq(orderChanges.id, changeId))
    .limit(1);
  if (!change || change.refundedAt || change.refundOre <= 0) return null;
  return refundOnline(db, providers, {
    orderId: change.restaurantOrderId,
    amountOre: change.refundOre,
    reason: 'Items the restaurant could not deliver',
    audit: SYSTEM_AUDIT,
    changeId,
    now,
  });
}

async function recordProviderRefund(
  tx: DbOrTx,
  order: RestaurantOrder,
  payment: Payment,
  p: {
    amountOre: number;
    providerRefundId: string;
    reason: string;
    audit: AuditContext;
    now: Date;
  },
): Promise<Refund> {
  const [refund] = await tx
    .insert(refunds)
    .values({
      paymentId: payment.id,
      restaurantOrderId: order.id,
      restaurantId: order.restaurantId,
      amountOre: p.amountOre,
      reason: p.reason,
      handled: 'provider',
      providerRefundId: p.providerRefundId,
      recordedBy: p.audit.actorUserId ?? null,
      createdAt: p.now,
    })
    .returning();
  await tx.insert(paymentTransactions).values({
    paymentId: payment.id,
    restaurantId: order.restaurantId,
    type: 'refund_online',
    amountOre: -p.amountOre,
    reason: p.reason,
    recordedBy: p.audit.actorUserId ?? null,
    createdAt: p.now,
  });
  const total = payment.amountRefundedOre + p.amountOre;
  const status = total === payment.amountPaidOre ? 'refunded' : 'partially_refunded';
  await tx
    .update(payments)
    .set({ amountRefundedOre: total, status, updatedAt: p.now })
    .where(eq(payments.id, payment.id));
  await enqueueEvent(tx, {
    aggregate: 'payment',
    aggregateId: payment.id,
    eventType: PAYMENT_EVENTS.refundRecorded,
    payload: {
      refundId: refund!.id,
      paymentId: payment.id,
      orderId: order.id,
      restaurantId: order.restaurantId,
      amountOre: p.amountOre,
      totalRefundedOre: total,
      status,
      handled: 'provider',
    },
  });
  await recordAudit(tx, p.audit, {
    action: 'payment.refunded',
    entity: 'payment',
    entityId: payment.id,
    restaurantId: order.restaurantId,
    before: { status: payment.status, amountRefundedOre: payment.amountRefundedOre },
    after: { status, amountRefundedOre: total },
    reason: p.reason,
    metadata: {
      orderId: order.id,
      refundId: refund!.id,
      amountOre: p.amountOre,
      handled: 'provider',
      providerRefundId: p.providerRefundId,
    },
  });
  return refund!;
}

/** Statuses after which an online-paid order's money goes back automatically (F25 §9). */
const AUTO_REFUND_REASONS: Record<string, string> = {
  rejected: 'Order rejected by the restaurant',
  cancelled_by_customer: 'Order cancelled by the customer',
  cancelled_by_restaurant: 'Order cancelled by the restaurant',
  cancelled_by_admin: 'Order cancelled by support',
  expired: 'Order not accepted in time',
  payment_expired: 'Paid after the payment window closed',
};

/** The worker: refunds the rest of an online-paid order that will not be delivered. */
export async function autoRefund(
  db: Db,
  providers: PaymentProviders,
  orderId: string,
  now = new Date(),
) {
  const [row] = await db
    .select({ status: restaurantOrders.status, method: payments.method })
    .from(restaurantOrders)
    .innerJoin(payments, eq(payments.restaurantOrderId, restaurantOrders.id))
    .where(eq(restaurantOrders.id, orderId))
    .limit(1);
  const reason = row && AUTO_REFUND_REASONS[row.status];
  if (!row || !reason || !isOnlineMethod(row.method)) return null;
  return refundOnline(db, providers, {
    orderId,
    amountOre: 'rest',
    reason,
    audit: SYSTEM_AUDIT,
    now,
  });
}

// ---------- webhooks ----------

/** What one event changed (stored with the event, returned to the PSP). */
type EventResult = Record<string, unknown>;

async function applyEvent(tx: DbOrTx, provider: string, event: PaymentEvent, now: Date) {
  const byCharge = (providerPaymentId: string) =>
    lockPayment(
      tx,
      and(eq(payments.provider, provider), eq(payments.providerPaymentId, providerPaymentId)),
    );

  switch (event.type) {
    case 'account.updated': {
      const [row] = await tx
        .update(paymentAccounts)
        .set({
          status: event.account.status,
          chargesEnabled: event.account.chargesEnabled,
          payoutsEnabled: event.account.payoutsEnabled,
          updatedAt: now,
        })
        .where(
          and(
            eq(paymentAccounts.provider, provider),
            eq(paymentAccounts.accountId, event.account.accountId),
          ),
        )
        .returning();
      if (!row) return { ignored: 'unknown_account' };
      await enqueueEvent(tx, {
        aggregate: 'restaurant',
        aggregateId: row.restaurantId,
        eventType: ONLINE_PAYMENT_EVENTS.accountUpdated,
        payload: {
          restaurantId: row.restaurantId,
          status: row.status,
          chargesEnabled: row.chargesEnabled,
        },
      });
      return { restaurantId: row.restaurantId, chargesEnabled: row.chargesEnabled };
    }
    case 'session.completed':
    case 'session.expired': {
      const [session] = await tx
        .select()
        .from(paymentSessions)
        .where(
          and(
            eq(paymentSessions.provider, provider),
            eq(paymentSessions.providerSessionId, event.sessionId),
          ),
        )
        .limit(1);
      if (!session) return { ignored: 'unknown_session' };
      const rows = await tx
        .select({ id: payments.id })
        .from(payments)
        .where(eq(payments.paymentSessionId, session.id))
        .orderBy(asc(payments.id));
      const out: Record<string, number> = {};
      for (const { id } of rows) {
        const payment = (await lockPayment(tx, eq(payments.id, id)))!;
        const outcome =
          event.type === 'session.completed'
            ? await markPaid(tx, payment, null, now)
            : (await failPayment(tx, payment, 'payment_timeout', now))
              ? 'expired'
              : 'unchanged';
        out[outcome] = (out[outcome] ?? 0) + 1;
      }
      if (event.type === 'session.expired') {
        await tx
          .update(paymentSessions)
          .set({ status: 'expired', updatedAt: now })
          .where(and(eq(paymentSessions.id, session.id), eq(paymentSessions.status, 'open')));
      }
      return { checkoutId: session.checkoutId, ...out };
    }
    case 'payment.succeeded': {
      const payment = await byCharge(event.providerPaymentId);
      if (!payment) return { ignored: 'unknown_payment' };
      return { paymentId: payment.id, outcome: await markPaid(tx, payment, event.amountOre, now) };
    }
    case 'payment.failed': {
      const payment = await byCharge(event.providerPaymentId);
      if (!payment) return { ignored: 'unknown_payment' };
      const failed = await failPayment(tx, payment, 'payment_failed', now);
      return { paymentId: payment.id, outcome: failed ? 'failed' : 'unchanged' };
    }
    case 'refund.succeeded': {
      const payment = await byCharge(event.providerPaymentId);
      if (!payment) return { ignored: 'unknown_payment' };
      const [known] = await tx
        .select({ id: refunds.id })
        .from(refunds)
        .where(eq(refunds.providerRefundId, event.providerRefundId))
        .limit(1);
      if (known) return { paymentId: payment.id, outcome: 'known' };
      // A refund made in the PSP's dashboard: recorded so the books match.
      const refundable = payment.amountPaidOre - payment.amountRefundedOre;
      if (!REFUNDABLE.includes(payment.status) || event.amountOre > refundable) {
        await tx
          .update(payments)
          .set({ needsReview: true, updatedAt: now })
          .where(eq(payments.id, payment.id));
        return { paymentId: payment.id, outcome: 'needs_review' };
      }
      const order = await lockOrderRow(tx, payment.restaurantOrderId);
      const refund = await recordProviderRefund(tx, order, payment, {
        amountOre: event.amountOre,
        providerRefundId: event.providerRefundId,
        reason: 'Refunded at the payment provider',
        audit: SYSTEM_AUDIT,
        now,
      });
      return { paymentId: payment.id, outcome: 'recorded', refundId: refund.id };
    }
    case 'chargeback.created': {
      const payment = await byCharge(event.providerPaymentId);
      if (!payment) return { ignored: 'unknown_payment' };
      await tx
        .update(payments)
        .set({ needsReview: true, updatedAt: now })
        .where(eq(payments.id, payment.id));
      await enqueueEvent(tx, {
        aggregate: 'payment',
        aggregateId: payment.id,
        eventType: ONLINE_PAYMENT_EVENTS.chargeback,
        payload: {
          paymentId: payment.id,
          orderId: payment.restaurantOrderId,
          restaurantId: payment.restaurantId,
          amountOre: event.amountOre,
          reason: event.reason,
        },
      });
      await recordAudit(tx, SYSTEM_AUDIT, {
        action: 'payment.chargeback',
        entity: 'payment',
        entityId: payment.id,
        restaurantId: payment.restaurantId,
        before: null,
        after: { needsReview: true },
        reason: event.reason,
        metadata: { orderId: payment.restaurantOrderId, amountOre: event.amountOre },
      });
      return { paymentId: payment.id, outcome: 'needs_review' };
    }
  }
}

// ---------- expiry and reconciliation (worker) ----------

/**
 * Online orders still unpaid when their page closed (+2 min grace) → `payment_expired`; their
 * sessions are closed at the PSP too (best effort: a payment landing later is refunded).
 */
export async function runPaymentExpiry(db: Db, providers: PaymentProviders, now = new Date()) {
  const cutoff = new Date(
    now.getTime() - (PAYMENT_SESSION_MINUTES + PAYMENT_EXPIRY_GRACE_MINUTES) * 60_000,
  );
  const sessions = await db
    .update(paymentSessions)
    .set({ status: 'expired', updatedAt: now })
    .where(
      and(
        eq(paymentSessions.status, 'open'),
        lte(
          paymentSessions.expiresAt,
          new Date(now.getTime() - PAYMENT_EXPIRY_GRACE_MINUTES * 60_000),
        ),
      ),
    )
    .returning();
  for (const s of sessions) {
    await providers
      .get(s.provider)
      ?.expireSession(s.providerSessionId)
      .catch((err: unknown) =>
        logger.warn({ err, sessionId: s.id }, 'Closing a payment session at the provider failed'),
      );
  }
  const due = await db
    .select({ id: payments.id })
    .from(payments)
    .innerJoin(restaurantOrders, eq(restaurantOrders.id, payments.restaurantOrderId))
    .where(
      and(
        eq(payments.status, 'pending'),
        eq(restaurantOrders.status, 'awaiting_payment'),
        lte(restaurantOrders.createdAt, cutoff),
      ),
    )
    .limit(500);
  let expired = 0;
  for (const { id } of due) {
    await db.transaction(async (tx) => {
      const payment = await lockPayment(tx, eq(payments.id, id));
      if (payment && (await failPayment(tx, payment, 'payment_timeout', now))) expired++;
    });
  }
  return { expired, sessions: sessions.length };
}

export interface ReconciliationMismatch {
  provider: string;
  providerPaymentId: string;
  paymentId: string | null;
  kind: 'paid_at_provider_only' | 'paid_here_only' | 'amount' | 'refunds' | 'unknown_charge';
  providerAmountOre: number | null;
  ourAmountOre: number | null;
}

/**
 * Nightly: the PSP's charges against our payments (last 48 h, up to an hour ago). Mismatches flag
 * the payment for review and log an error (the error tracker alerts the admins).
 */
export async function reconcilePayments(db: Db, providers: PaymentProviders, now = new Date()) {
  const from = new Date(now.getTime() - RECONCILE_LOOKBACK_HOURS * 3600_000);
  const to = new Date(now.getTime() - 3600_000);
  const mismatches: ReconciliationMismatch[] = [];
  let checked = 0;
  for (const name of providers.names) {
    const provider: PaymentProvider = providers.get(name)!;
    if (!provider.listCharges) continue;
    const accounts = await db
      .select({ id: paymentAccounts.accountId })
      .from(paymentAccounts)
      .where(eq(paymentAccounts.provider, name));
    const charges = await provider.listCharges({ from, to, accounts: accounts.map((a) => a.id) });
    const ours = await db
      .select()
      .from(payments)
      .where(
        and(
          eq(payments.provider, name),
          isNotNull(payments.providerPaymentId),
          gte(payments.createdAt, from),
          lt(payments.createdAt, to),
        ),
      );
    const byId = new Map(ours.map((p) => [p.providerPaymentId!, p]));
    const seen = new Set<string>();
    for (const c of charges) {
      checked++;
      seen.add(c.providerPaymentId);
      const p = byId.get(c.providerPaymentId);
      const base = {
        provider: name,
        providerPaymentId: c.providerPaymentId,
        paymentId: p?.id ?? null,
        providerAmountOre: c.amountOre,
        ourAmountOre: p?.amountPaidOre ?? null,
      };
      if (!p) {
        mismatches.push({ ...base, kind: 'unknown_charge' });
      } else if (c.status === 'succeeded' && !PAID_LIKE.includes(p.status)) {
        mismatches.push({ ...base, kind: 'paid_at_provider_only' });
      } else if (c.status !== 'succeeded' && PAID_LIKE.includes(p.status)) {
        mismatches.push({ ...base, kind: 'paid_here_only' });
      } else if (c.status === 'succeeded' && c.amountOre !== p.amountPaidOre) {
        mismatches.push({ ...base, kind: 'amount' });
      } else if (c.status === 'succeeded' && c.amountRefundedOre !== p.amountRefundedOre) {
        mismatches.push({
          ...base,
          kind: 'refunds',
          providerAmountOre: c.amountRefundedOre,
          ourAmountOre: p.amountRefundedOre,
        });
      }
    }
    for (const p of ours) {
      if (seen.has(p.providerPaymentId!) || !PAID_LIKE.includes(p.status)) continue;
      checked++;
      mismatches.push({
        provider: name,
        providerPaymentId: p.providerPaymentId!,
        paymentId: p.id,
        kind: 'paid_here_only',
        providerAmountOre: null,
        ourAmountOre: p.amountPaidOre,
      });
    }
  }
  const flagged = mismatches.map((m) => m.paymentId).filter((id): id is string => !!id);
  if (flagged.length) {
    await db
      .update(payments)
      .set({ needsReview: true, updatedAt: now })
      .where(inArray(payments.id, flagged));
  }
  if (mismatches.length) {
    logger.error({ mismatches }, 'Online payment reconciliation found mismatches');
  }
  return { checked, mismatches };
}

/** Once per Copenhagen day after 03:00 (several workers: a Redis key decides who runs it). */
export async function maybeReconcile(
  db: Db,
  redis: Redis,
  providers: PaymentProviders,
  now = new Date(),
) {
  const parts = toCopenhagenParts(now);
  if (parts.hour < RECONCILE_HOUR || !providers.names.length) return null;
  const claimed = await redis.set(`payments:reconciled:${parts.date}`, '1', 'EX', 172_800, 'NX');
  if (!claimed) return null;
  return reconcilePayments(db, providers, now);
}

// ---------- the service ----------

export interface CheckoutPaymentStatus {
  checkoutId: string;
  status: 'not_required' | 'awaiting_payment' | 'paid' | 'partially_paid' | 'failed';
  session: PaymentSession | null;
  orders: {
    orderId: string;
    orderNumber: string;
    restaurantName: string;
    orderStatus: string;
    paymentMethod: string;
    paymentStatus: string;
    amountOre: number;
  }[];
}

export function createOnlinePaymentService({
  db,
  providers,
  appPublicUrl,
}: {
  db: Db;
  providers: PaymentProviders;
  appPublicUrl: string;
}) {
  async function accountOf(restaurantId: string) {
    const provider = providers.primary;
    if (!provider) return null;
    const [row] = await db
      .select()
      .from(paymentAccounts)
      .where(
        and(
          eq(paymentAccounts.restaurantId, restaurantId),
          eq(paymentAccounts.provider, provider.name),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  async function loadStatus(checkoutId: string): Promise<CheckoutPaymentStatus> {
    const rows = await db
      .select({ order: restaurantOrders, payment: payments })
      .from(restaurantOrders)
      .innerJoin(payments, eq(payments.restaurantOrderId, restaurantOrders.id))
      .where(eq(restaurantOrders.checkoutId, checkoutId))
      .orderBy(asc(restaurantOrders.orderNumber));
    const online = rows.filter((r) => isOnlineMethod(r.payment.method));
    const [session] = await db
      .select()
      .from(paymentSessions)
      .where(eq(paymentSessions.checkoutId, checkoutId))
      .orderBy(sql`${paymentSessions.createdAt} desc`)
      .limit(1);
    const paid = online.filter((r) => PAID_LIKE.includes(r.payment.status)).length;
    const pending = online.filter((r) => r.payment.status === 'pending').length;
    const status: CheckoutPaymentStatus['status'] = !online.length
      ? 'not_required'
      : pending
        ? 'awaiting_payment'
        : paid === online.length
          ? 'paid'
          : paid
            ? 'partially_paid'
            : 'failed';
    return {
      checkoutId,
      status,
      session: session ?? null,
      orders: rows.map(({ order, payment }) => ({
        orderId: order.id,
        orderNumber: order.orderNumber,
        restaurantName: order.restaurantSnapshot.name,
        orderStatus: order.status,
        paymentMethod: payment.method,
        paymentStatus: payment.status,
        amountOre: payment.amountDueOre,
      })),
    };
  }

  return {
    /** The restaurant's account and whether its customers can pay online now. */
    async account(restaurantId: string) {
      const account = await accountOf(restaurantId);
      const platform = await onlinePaymentsOn(db, providers);
      return {
        provider: providers.primary?.name ?? null,
        live: providers.primary?.live === true,
        account,
        platformEnabled: platform,
        available: platform && !!account?.chargesEnabled,
      };
    },

    /** A PSP-hosted onboarding page (owner). The account's state then arrives by webhook. */
    async onboardingLink(restaurantId: string, audit: AuditContext, now = new Date()) {
      const provider = providers.primary;
      if (!provider) throw OnlinePaymentErrors.unavailable();
      const existing = await accountOf(restaurantId);
      let link: Awaited<ReturnType<PaymentProvider['createOnboardingLink']>>;
      try {
        link = await provider.createOnboardingLink({
          restaurantId,
          accountId: existing?.accountId ?? null,
          returnUrl: `${appPublicUrl}/merchant/${restaurantId}/payments/account?onboarding=return`,
        });
      } catch (err) {
        if (err instanceof PaymentProviderError) throw OnlinePaymentErrors.provider();
        throw err;
      }
      const account = await db.transaction(async (tx) => {
        let row: PaymentAccount;
        if (existing) {
          row = existing;
        } else {
          const [inserted] = await tx
            .insert(paymentAccounts)
            .values({
              restaurantId,
              provider: provider.name,
              accountId: link.accountId,
              createdAt: now,
              updatedAt: now,
            })
            .onConflictDoNothing()
            .returning();
          row = inserted ?? (await accountOf(restaurantId))!;
          await recordAudit(tx, audit, {
            action: 'payment_account.created',
            entity: 'payment_account',
            entityId: row.id,
            restaurantId,
            before: null,
            after: { provider: row.provider, accountId: row.accountId, status: row.status },
          });
        }
        return row;
      });
      return { url: link.url, expiresAt: link.expiresAt, account };
    },

    /**
     * The open payment page of a checkout, created when missing (after a PSP hiccup at checkout).
     * null: nothing to pay, the window closed, or the PSP is unreachable (the caller retries).
     */
    async ensureSession(checkoutId: string, now = new Date()): Promise<PaymentSession | null> {
      const [open] = await db
        .select()
        .from(paymentSessions)
        .where(and(eq(paymentSessions.checkoutId, checkoutId), eq(paymentSessions.status, 'open')))
        .limit(1);
      if (open) return open.expiresAt > now ? open : null;
      const [checkout] = await db
        .select()
        .from(checkouts)
        .where(eq(checkouts.id, checkoutId))
        .limit(1);
      if (!checkout) return null;
      const expiresAt = new Date(checkout.createdAt.getTime() + PAYMENT_SESSION_MINUTES * 60_000);
      if (expiresAt.getTime() - now.getTime() < 60_000) return null;
      const provider = providers.primary;
      if (!provider) return null;
      const rows = await db
        .select({ payment: payments, order: restaurantOrders, account: paymentAccounts })
        .from(payments)
        .innerJoin(restaurantOrders, eq(restaurantOrders.id, payments.restaurantOrderId))
        .leftJoin(
          paymentAccounts,
          and(
            eq(paymentAccounts.restaurantId, payments.restaurantId),
            eq(paymentAccounts.provider, provider.name),
            eq(paymentAccounts.chargesEnabled, true),
          ),
        )
        .where(
          and(
            eq(restaurantOrders.checkoutId, checkoutId),
            eq(restaurantOrders.status, 'awaiting_payment'),
            eq(payments.status, 'pending'),
          ),
        );
      // Stripe direct charges use one hosted page per restaurant. The status endpoint
      // opens the next page only after the current payment has been settled.
      if (provider.separateSessions) {
        rows.sort((a, b) => a.order.orderNumber.localeCompare(b.order.orderNumber));
        rows.splice(1);
      }
      if (!rows.length || rows.some((r) => !r.account)) return null;
      const method = METHOD_OF[rows[0]!.payment.method]!;
      let created: Awaited<ReturnType<PaymentProvider['createSession']>>;
      try {
        created = await provider.createSession({
          reference: checkoutId,
          method,
          charges: rows.map((r) => ({
            reference: r.payment.id,
            accountId: r.account!.accountId,
            amountOre: r.payment.amountDueOre,
            description: `${r.order.restaurantSnapshot.name} · ${r.order.orderNumber}`,
          })),
          returnUrl: `${appPublicUrl}/orders/${checkoutId}?payment=return`,
          expiresAt,
        });
      } catch (err) {
        if (!(err instanceof PaymentProviderError)) throw err;
        logger.warn({ err, checkoutId }, 'Creating a payment session failed');
        return null;
      }
      try {
        return await db.transaction(async (tx) => {
          const [session] = await tx
            .insert(paymentSessions)
            .values({
              checkoutId,
              provider: provider.name,
              providerSessionId: created.sessionId,
              method,
              url: created.url,
              expiresAt: created.expiresAt,
              createdAt: now,
              updatedAt: now,
            })
            .returning();
          for (const c of created.charges) {
            const r = rows.find((x) => x.payment.id === c.reference)!;
            await tx
              .update(payments)
              .set({
                provider: provider.name,
                providerAccountId: r.account!.accountId,
                providerPaymentId: c.providerPaymentId,
                paymentSessionId: session!.id,
                updatedAt: now,
              })
              .where(eq(payments.id, c.reference));
          }
          return session!;
        });
      } catch (err) {
        if (getPgErrorCode(err) !== '23505') throw err;
        // Another request opened a page first: close ours and use theirs.
        const [theirs] = await db
          .select()
          .from(paymentSessions)
          .where(
            and(eq(paymentSessions.checkoutId, checkoutId), eq(paymentSessions.status, 'open')),
          )
          .limit(1);
        if (theirs?.providerSessionId !== created.sessionId)
          await provider.expireSession(created.sessionId).catch(() => undefined);
        return theirs ?? null;
      }
    },

    status: loadStatus,

    /**
     * A PSP webhook: verified against the raw body, stored once per event id, applied in the same
     * transaction (a failure rolls back and the PSP retries; a replay is a no-op).
     */
    async webhook(
      providerName: string,
      rawBody: Buffer,
      headers: Record<string, string | undefined>,
      now = new Date(),
    ) {
      const provider = providers.get(providerName);
      if (!provider) throw Errors.notFound('Payment provider');
      const event = await provider.verifyWebhook(rawBody, headers);
      if (event === 'ignored') return { ignored: true };
      if (!event) throw OnlinePaymentErrors.webhookInvalid();
      return db.transaction(async (tx) => {
        const [stored] = await tx
          .insert(webhookEvents)
          .values({
            provider: provider.name,
            eventId: event.id,
            type: event.type,
            occurredAt: event.occurredAt,
            createdAt: now,
          })
          .onConflictDoNothing()
          .returning({ id: webhookEvents.id });
        if (!stored) return { eventId: event.id, type: event.type, duplicate: true, result: {} };
        const result: EventResult = await applyEvent(tx, provider.name, event, now);
        await tx.update(webhookEvents).set({ result }).where(eq(webhookEvents.id, stored.id));
        return { eventId: event.id, type: event.type, duplicate: false, result };
      });
    },

    /** Staff (owner, manager) refund their restaurant's online order. */
    refund: (input: RefundInput) => refundOnline(db, providers, input),
  };
}

export type OnlinePaymentService = ReturnType<typeof createOnlinePaymentService>;

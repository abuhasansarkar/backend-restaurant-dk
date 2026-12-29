import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { ASSIGNMENT_STATUSES, FAIL_REASONS, HANDOVER_METHODS } from '../config/delivery.js';
import { REFUND_METHODS } from '../config/payments.js';
import { createdAt, idColumn, updatedAt } from './columns.js';
import { restaurants } from './merchants.js';
import { payments, restaurantOrders } from './orders.js';
import { users } from './users.js';

export type AssignmentStatus = (typeof ASSIGNMENT_STATUSES)[number];

/** A driver's working time in one restaurant (F16). F17 adds the cash reconciliation columns. */
export const driverShifts = pgTable(
  'driver_shifts',
  {
    id: idColumn(),
    restaurantId: uuid('restaurant_id')
      .notNull()
      .references(() => restaurants.id, { onDelete: 'cascade' }),
    driverUserId: uuid('driver_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    /** driver · deactivated (F15) · auto (F17 forgotten shifts). */
    endedBy: text('ended_by'),
    /** driver, or `auto` when a collection was recorded without an open shift (F17). */
    startedBy: text('started_by').notNull().default('driver'),
    // --- Cash reconciliation (F17): set once by a manager; the shift is then locked. ---
    expectedCashOre: integer('expected_cash_ore'),
    handedInCashOre: integer('handed_in_cash_ore'),
    /** handed in − expected, at reconciliation. Later corrections are `adjustment` rows. */
    differenceOre: integer('difference_ore'),
    reconciliationNote: text('reconciliation_note'),
    reconciledBy: uuid('reconciled_by').references(() => users.id, { onDelete: 'set null' }),
    reconciledAt: timestamp('reconciled_at', { withTimezone: true }),
    /** Forgotten shift ended by the worker, or a difference at reconciliation. */
    needsReview: boolean('needs_review').notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('driver_shifts_one_open_uq')
      .on(t.driverUserId, t.restaurantId)
      .where(sql`${t.endedAt} is null`),
    index('driver_shifts_restaurant_idx').on(t.restaurantId, t.startedAt),
    check(
      'driver_shifts_reconciled_after_end',
      sql`${t.reconciledAt} is null or ${t.endedAt} is not null`,
    ),
  ],
);

/**
 * Which driver delivers an order. One active assignment per order; re-assigning closes the old
 * one as `unassigned`. `version` guards the driver's (possibly offline-queued) actions.
 */
export const deliveryAssignments = pgTable(
  'delivery_assignments',
  {
    id: idColumn(),
    restaurantOrderId: uuid('restaurant_order_id')
      .notNull()
      .references(() => restaurantOrders.id, { onDelete: 'cascade' }),
    restaurantId: uuid('restaurant_id')
      .notNull()
      .references(() => restaurants.id, { onDelete: 'cascade' }),
    driverUserId: uuid('driver_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    shiftId: uuid('shift_id').references(() => driverShifts.id, { onDelete: 'set null' }),
    status: text('status', { enum: ASSIGNMENT_STATUSES }).notNull().default('assigned'),
    version: integer('version').notNull().default(1),
    assignedBy: uuid('assigned_by').references(() => users.id, { onDelete: 'set null' }),
    assignedAt: timestamp('assigned_at', { withTimezone: true }).notNull(),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }),
    pickedUpAt: timestamp('picked_up_at', { withTimezone: true }),
    outForDeliveryAt: timestamp('out_for_delivery_at', { withTimezone: true }),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
    /** F33: how the handover was confirmed; null until delivered. */
    handover: text('handover', { enum: HANDOVER_METHODS }),
    pinAttempts: integer('pin_attempts').notNull().default(0),
    /** F37: the driver saw valid ID for an age-restricted order. */
    idCheckedAt: timestamp('id_checked_at', { withTimezone: true }),
    failedAt: timestamp('failed_at', { withTimezone: true }),
    failReason: text('fail_reason', { enum: FAIL_REASONS }),
    failNote: text('fail_note'),
    unassignedAt: timestamp('unassigned_at', { withTimezone: true }),
    unassignReason: text('unassign_reason'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('delivery_assignments_one_active_uq')
      .on(t.restaurantOrderId)
      .where(sql`${t.status} in ('assigned', 'accepted', 'picked_up', 'out_for_delivery')`),
    index('delivery_assignments_driver_idx').on(t.driverUserId, t.status, t.assignedAt),
    index('delivery_assignments_order_idx').on(t.restaurantOrderId),
  ],
);

export const deliveryStatusHistory = pgTable(
  'delivery_status_history',
  {
    id: idColumn(),
    assignmentId: uuid('assignment_id')
      .notNull()
      .references(() => deliveryAssignments.id, { onDelete: 'cascade' }),
    fromStatus: text('from_status', { enum: ASSIGNMENT_STATUSES }),
    toStatus: text('to_status', { enum: ASSIGNMENT_STATUSES }).notNull(),
    actorUserId: uuid('actor_user_id'),
    actorRole: text('actor_role').notNull(),
    reason: text('reason'),
    createdAt: createdAt(),
  },
  (t) => [index('delivery_status_history_assignment_idx').on(t.assignmentId, t.createdAt)],
);

export const PAYMENT_TRANSACTION_TYPES = [
  'cash_collection',
  'terminal_collection',
  'refund_offline', // F17
  'adjustment', // F17
  'online_payment', // F25
  'refund_online', // F25
] as const;

/**
 * Money movements (F16 writes collections; F17 adds offline refunds and shift adjustments).
 * Never edited: corrections are new rows. Refunds are negative. A shift adjustment has no
 * payment: it corrects the cash a driver handed in after the shift was reconciled.
 */
export const paymentTransactions = pgTable(
  'payment_transactions',
  {
    id: idColumn(),
    paymentId: uuid('payment_id').references(() => payments.id, { onDelete: 'cascade' }),
    restaurantId: uuid('restaurant_id').notNull(),
    type: text('type', { enum: PAYMENT_TRANSACTION_TYPES }).notNull(),
    amountOre: integer('amount_ore').notNull(),
    terminalRef: text('terminal_ref'),
    shiftId: uuid('shift_id').references(() => driverShifts.id, { onDelete: 'set null' }),
    assignmentId: uuid('assignment_id').references(() => deliveryAssignments.id, {
      onDelete: 'set null',
    }),
    recordedBy: uuid('recorded_by').references(() => users.id, { onDelete: 'set null' }),
    /** Refunds and adjustments say why. */
    reason: text('reason'),
    createdAt: createdAt(),
  },
  (t) => [
    check('payment_transactions_amount', sql`${t.amountOre} between -10000000 and 10000000`),
    // Only shift adjustments stand without a payment (their shift may be gone later: GDPR).
    check(
      'payment_transactions_payment_or_adjustment',
      sql`${t.paymentId} is not null or ${t.type} = 'adjustment'`,
    ),
    index('payment_transactions_payment_idx').on(t.paymentId),
    index('payment_transactions_shift_idx').on(t.shiftId),
  ],
);

/** An offline refund (F17 MVP): the restaurant pays the customer back outside the platform. */
export const refunds = pgTable(
  'refunds',
  {
    id: idColumn(),
    paymentId: uuid('payment_id')
      .notNull()
      .references(() => payments.id, { onDelete: 'cascade' }),
    restaurantOrderId: uuid('restaurant_order_id')
      .notNull()
      .references(() => restaurantOrders.id, { onDelete: 'cascade' }),
    restaurantId: uuid('restaurant_id').notNull(),
    amountOre: integer('amount_ore').notNull(),
    reason: text('reason').notNull(),
    /** `offline`: the restaurant paid back itself (F17); `provider`: refunded through the PSP (F25). */
    handled: text('handled', { enum: ['offline', 'provider'] })
      .notNull()
      .default('offline'),
    providerRefundId: text('provider_refund_id'),
    /** P07: how the restaurant paid back an offline refund (null: not stated / provider). */
    method: text('method', { enum: REFUND_METHODS }),
    recordedBy: uuid('recorded_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [
    check('refunds_amount', sql`${t.amountOre} > 0`),
    index('refunds_payment_idx').on(t.paymentId),
    uniqueIndex('refunds_provider_refund_uq')
      .on(t.providerRefundId)
      .where(sql`${t.providerRefundId} is not null`),
    index('refunds_restaurant_created_idx').on(t.restaurantId, t.createdAt),
  ],
);

export type DriverShift = typeof driverShifts.$inferSelect;
export type PaymentTransaction = typeof paymentTransactions.$inferSelect;
export type Refund = typeof refunds.$inferSelect;
export type DeliveryAssignment = typeof deliveryAssignments.$inferSelect;

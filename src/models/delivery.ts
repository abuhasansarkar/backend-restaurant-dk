import { sql } from 'drizzle-orm';
import {
  check,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { ASSIGNMENT_STATUSES, FAIL_REASONS } from '../config/delivery.js';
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
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('driver_shifts_one_open_uq')
      .on(t.driverUserId, t.restaurantId)
      .where(sql`${t.endedAt} is null`),
    index('driver_shifts_restaurant_idx').on(t.restaurantId, t.startedAt),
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
] as const;

/**
 * Money movements recorded against a payment (F16 writes collections; F17 adds refunds,
 * adjustments and shift reconciliation). Never edited: corrections are new rows.
 */
export const paymentTransactions = pgTable(
  'payment_transactions',
  {
    id: idColumn(),
    paymentId: uuid('payment_id')
      .notNull()
      .references(() => payments.id, { onDelete: 'cascade' }),
    restaurantId: uuid('restaurant_id').notNull(),
    type: text('type', { enum: PAYMENT_TRANSACTION_TYPES }).notNull(),
    amountOre: integer('amount_ore').notNull(),
    terminalRef: text('terminal_ref'),
    shiftId: uuid('shift_id').references(() => driverShifts.id, { onDelete: 'set null' }),
    assignmentId: uuid('assignment_id').references(() => deliveryAssignments.id, {
      onDelete: 'set null',
    }),
    recordedBy: uuid('recorded_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [
    check('payment_transactions_amount', sql`${t.amountOre} between -10000000 and 10000000`),
    index('payment_transactions_payment_idx').on(t.paymentId),
    index('payment_transactions_shift_idx').on(t.shiftId),
  ],
);

export type DriverShift = typeof driverShifts.$inferSelect;
export type DeliveryAssignment = typeof deliveryAssignments.$inferSelect;

import type { CouponSnapshot } from '../config/coupons.js';
import type { OrderComboSnapshot } from '../config/combos.js';
import type { OrderOfferSnapshot } from '../config/offers.js';
import { notInArray, sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { PAYMENT_COLLECTION_METHODS } from '../config/payments.js';
import type { CartAddress } from './cart.js';
import { FULFILMENTS } from './cart.js';
import { createdAt, geographyPoint, idColumn, updatedAt } from './columns.js';
import { restaurants } from './merchants.js';
import { customers, LOCALES, users } from './users.js';
import { deliveryZones } from './zones.js';

/** F14 state machine; F13 only creates `placed`. */
export const ORDER_STATUSES = [
  'placed',
  'accepted',
  'preparing',
  'ready',
  'picked_up',
  'out_for_delivery',
  'delivered',
  'delivery_failed',
  'completed',
  'rejected',
  'cancelled_by_customer',
  'cancelled_by_restaurant',
  'cancelled_by_admin',
  'expired',
  // F25: online orders wait for a verified payment before the restaurant sees them.
  'awaiting_payment',
  'payment_expired',
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

/** Not finished yet: counts towards the COD limit (D10). */
export const OPEN_ORDER_STATUSES = [
  'placed',
  'accepted',
  'preparing',
  'ready',
  'out_for_delivery',
  // Waiting for the restaurant's decision (retry or close) after a failed delivery (F16).
  'delivery_failed',
] as const satisfies readonly OrderStatus[];

/** F25: online orders before (or without) a verified payment: never shown to restaurants. */
export const HIDDEN_ORDER_STATUSES = [
  'awaiting_payment',
  'payment_expired',
] as const satisfies readonly OrderStatus[];

export const PAYMENT_METHODS = [
  'pay_on_delivery',
  'pay_at_pickup',
  'online_card',
  'online_mobilepay',
] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];
export const COD_PAYMENT_METHODS = ['pay_on_delivery', 'pay_at_pickup'] as const;
export const ONLINE_PAYMENT_METHODS = ['online_card', 'online_mobilepay'] as const;
export type OnlinePaymentMethod = (typeof ONLINE_PAYMENT_METHODS)[number];
export const isOnlineMethod = (m: string): m is OnlinePaymentMethod =>
  (ONLINE_PAYMENT_METHODS as readonly string[]).includes(m);

export const PAYMENT_STATUSES = [
  'unpaid',
  'pending',
  'paid',
  'failed',
  'uncollected',
  'cancelled',
  'partially_refunded',
  'refunded',
] as const;

export interface OrderContact {
  name: string;
  phone: string;
}

/** The delivery address as it was at checkout (with the saved address's instructions). */
export interface OrderAddress extends CartAddress {
  instructions: string | null;
}

/** The restaurant as it was at checkout (receipt data). */
export interface OrderRestaurant {
  name: string;
  cvr: string;
  legalName: string;
  phone: string | null;
  street: string | null;
  postcode: string | null;
  city: string | null;
}

/** An allergen as declared at checkout. */
export interface OrderAllergen {
  code: string;
  level: 'contains' | 'may_contain';
}

/** VAT included in a total, per rate (basis points: 2500 = 25 %). */
export interface VatLine {
  rateBp: number;
  grossOre: number;
  vatOre: number;
}

/**
 * The parent of one customer purchase (F13). It only groups restaurant orders: each order has its
 * own status, payment and lifecycle. `contact_phone` is always set (customer or guest) and drives
 * the COD limits.
 */
export const checkouts = pgTable(
  'checkouts',
  {
    id: idColumn(),
    customerId: uuid('customer_id').references(() => customers.userId, { onDelete: 'set null' }),
    contact: jsonb('contact').$type<OrderContact>().notNull(),
    contactPhone: text('contact_phone').notNull(),
    /** Language for messages about this checkout (guests have no account locale, F18). */
    locale: text('locale', { enum: LOCALES }).notNull().default('da'),
    /** `u:{userId}` or `g:{sha256(phone)}`; with the key, the safety net against duplicates. */
    idempotencyScope: text('idempotency_scope').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    totalOre: integer('total_ore').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('checkouts_idempotency_uq').on(t.idempotencyScope, t.idempotencyKey),
    index('checkouts_customer_idx').on(t.customerId, t.createdAt.desc(), t.id.desc()),
    index('checkouts_contact_phone_idx').on(t.contactPhone),
    check('checkouts_total_nonneg', sql`${t.totalOre} >= 0`),
  ],
);

/**
 * One restaurant's part of a checkout, fully independent once placed. Everything shown on the
 * receipt is a snapshot. ✅ `marketplace_commission_ore` is always 0, enforced by the database.
 */
export const restaurantOrders = pgTable(
  'restaurant_orders',
  {
    id: idColumn(),
    checkoutId: uuid('checkout_id')
      .notNull()
      .references(() => checkouts.id, { onDelete: 'cascade' }),
    restaurantId: uuid('restaurant_id')
      .notNull()
      .references(() => restaurants.id, { onDelete: 'restrict' }),
    customerId: uuid('customer_id').references(() => customers.userId, { onDelete: 'set null' }),
    orderNumber: text('order_number').notNull(),
    fulfilment: text('fulfilment', { enum: FULFILMENTS }).notNull(),
    scheduledFor: timestamp('scheduled_for', { withTimezone: true }),
    status: text('status', { enum: ORDER_STATUSES }).notNull().default('placed'),
    contact: jsonb('contact').$type<OrderContact>().notNull(),
    restaurantSnapshot: jsonb('restaurant_snapshot').$type<OrderRestaurant>().notNull(),
    address: jsonb('address').$type<OrderAddress>(),
    addressPoint: geographyPoint('address_point'),
    zoneId: uuid('zone_id').references(() => deliveryZones.id, { onDelete: 'set null' }),
    note: text('note'),
    itemsSubtotalOre: integer('items_subtotal_ore').notNull(),
    deliveryFeeOre: integer('delivery_fee_ore').notNull().default(0),
    serviceFeeOre: integer('service_fee_ore').notNull().default(0),
    discountOre: integer('discount_ore').notNull().default(0),
    /** F27: the coupon as it was when the order was placed (null: no coupon). */
    couponSnapshot: jsonb('coupon_snapshot').$type<CouponSnapshot>(),
    marketplaceCommissionOre: integer('marketplace_commission_ore').notNull().default(0),
    totalOre: integer('total_ore').notNull(),
    vatBreakdown: jsonb('vat_breakdown').$type<VatLine[]>().notNull(),
    /** Prep time and ETA promised at checkout (F14 replaces them on acceptance). */
    prepMinutes: integer('prep_minutes').notNull(),
    etaMin: integer('eta_min'),
    etaMax: integer('eta_max'),
    /**
     * When the order became active for the restaurant: placement for ASAP orders, the alarm time
     * (scheduled_for − prep − 10 min) for scheduled ones. Escalation and expiry count from here.
     */
    releasedAt: timestamp('released_at', { withTimezone: true }),
    escalatedAt: timestamp('escalated_at', { withTimezone: true }),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }),
    estimatedReadyAt: timestamp('estimated_ready_at', { withTimezone: true }),
    estimatedDeliveryAt: timestamp('estimated_delivery_at', { withTimezone: true }),
    readyAt: timestamp('ready_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    cancelReason: text('cancel_reason'),
    /** Free text from staff or admin; never sent to the customer. */
    cancelNote: text('cancel_note'),
    /** When a final state was reached. */
    closedAt: timestamp('closed_at', { withTimezone: true }),
    /** F33: the customer's code for the driver (delivery orders). Never in staff or driver views. */
    deliveryPin: text('delivery_pin'),
    /** F37: the highest age limit among the lines; ID is checked at the handover. */
    minAge: integer('min_age'),
    /** F37: the customer declared the age at checkout. */
    ageConfirmedAt: timestamp('age_confirmed_at', { withTimezone: true }),
    /** The kitchen screen saw an accepted order's cancellation (F19); until then it stays red. */
    kitchenAckAt: timestamp('kitchen_ack_at', { withTimezone: true }),
    /** Optimistic lock for status changes (F14). */
    version: integer('version').notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('restaurant_orders_number_uq').on(t.restaurantId, t.orderNumber),
    index('restaurant_orders_restaurant_status_idx').on(
      t.restaurantId,
      t.status,
      t.createdAt.desc(),
    ),
    // Reports and exports (F20): one restaurant's orders by placement time.
    index('restaurant_orders_restaurant_created_idx').on(t.restaurantId, t.createdAt),
    index('restaurant_orders_checkout_idx').on(t.checkoutId),
    index('restaurant_orders_customer_idx').on(t.customerId),
    // The lifecycle sweep: unaccepted orders, and scheduled orders waiting for release.
    index('restaurant_orders_placed_released_idx')
      .on(t.releasedAt)
      .where(sql`${t.status} = 'placed'`),
    index('restaurant_orders_unreleased_idx')
      .on(t.scheduledFor)
      .where(sql`${t.releasedAt} is null`),
    check(
      'restaurant_orders_pin',
      sql`${t.deliveryPin} is null or ${t.deliveryPin} ~ '^[0-9]{4}$'`,
    ),
    check('restaurant_orders_no_commission', sql`${t.marketplaceCommissionOre} = 0`),
    check(
      'restaurant_orders_total',
      sql`${t.totalOre} = ${t.itemsSubtotalOre} + ${t.deliveryFeeOre} + ${t.serviceFeeOre} - ${t.discountOre}`,
    ),
    check(
      'restaurant_orders_amounts_nonneg',
      sql`${t.itemsSubtotalOre} >= 0 and ${t.deliveryFeeOre} >= 0 and ${t.serviceFeeOre} >= 0 and ${t.discountOre} >= 0 and ${t.totalOre} >= 0`,
    ),
    check(
      'restaurant_orders_address',
      sql`${t.fulfilment} = 'pickup' or (${t.address} is not null and ${t.addressPoint} is not null)`,
    ),
  ],
);

/** A line as it was ordered: names, prices and allergens are snapshots. No FK to the menu. */
export const orderItems = pgTable(
  'order_items',
  {
    id: idColumn(),
    restaurantOrderId: uuid('restaurant_order_id')
      .notNull()
      .references(() => restaurantOrders.id, { onDelete: 'cascade' }),
    restaurantId: uuid('restaurant_id').notNull(),
    /** The menu item; null for a combo line (F28). */
    itemId: uuid('item_id'),
    /** F28: the combo, and what it was made of when ordered (names, parts, VAT split). */
    comboId: uuid('combo_id'),
    combo: jsonb('combo').$type<OrderComboSnapshot>(),
    nameDa: text('name_da').notNull(),
    nameEn: text('name_en'),
    variant: jsonb('variant').$type<{ id: string; nameDa: string; nameEn: string | null }>(),
    unitPriceOre: integer('unit_price_ore').notNull(),
    qty: integer('qty').notNull(),
    lineTotalOre: integer('line_total_ore').notNull(),
    vatRateBp: integer('vat_rate_bp').notNull(),
    vatOre: integer('vat_ore').notNull(),
    note: text('note'),
    allergens: jsonb('allergens').$type<OrderAllergen[]>().notNull().default([]),
    /** F37: the item's age limit when ordered (combo: the highest of its parts). */
    minAge: integer('min_age'),
    /** F39: who in a group order this line is for. */
    forName: text('for_name'),
    /** F42: the unit price without the offer; `unit_price_ore` is what is paid. Null = no offer. */
    normalUnitPriceOre: integer('normal_unit_price_ore'),
    offer: jsonb('offer').$type<OrderOfferSnapshot>(),
    /** F42: whether coupons count this line (items on offer usually do not). */
    couponEligible: boolean('coupon_eligible').notNull().default(true),
    sort: integer('sort').notNull().default(0),
  },
  (t) => [
    index('order_items_order_idx').on(t.restaurantOrderId),
    // F42: what each offer sold.
    index('order_items_offer_idx')
      .on(sql`(${t.offer}->>'offerId')`)
      .where(sql`${t.offer} is not null`),
    check('order_items_line_total', sql`${t.lineTotalOre} = ${t.unitPriceOre} * ${t.qty}`),
    check('order_items_qty', sql`${t.qty} > 0`),
    check(
      'order_items_offer',
      sql`(${t.offer} is null) = (${t.normalUnitPriceOre} is null) and (${t.normalUnitPriceOre} is null or ${t.normalUnitPriceOre} > ${t.unitPriceOre})`,
    ),
    check(
      'order_items_kind',
      sql`(${t.itemId} is null) <> (${t.comboId} is null) and (${t.comboId} is null) = (${t.combo} is null)`,
    ),
  ],
);

export const orderItemModifiers = pgTable(
  'order_item_modifiers',
  {
    id: idColumn(),
    orderItemId: uuid('order_item_id')
      .notNull()
      .references(() => orderItems.id, { onDelete: 'cascade' }),
    optionId: uuid('option_id').notNull(),
    groupId: uuid('group_id').notNull(),
    nameDa: text('name_da').notNull(),
    nameEn: text('name_en'),
    priceDeltaOre: integer('price_delta_ore').notNull(),
  },
  (t) => [index('order_item_modifiers_item_idx').on(t.orderItemId)],
);

/**
 * Who owes what to which restaurant (one per order). Separate from the order status (F17).
 * ✅ We never hold restaurant funds: COD is paid to the restaurant or its driver.
 */
export const payments = pgTable(
  'payments',
  {
    id: idColumn(),
    restaurantOrderId: uuid('restaurant_order_id')
      .notNull()
      .references(() => restaurantOrders.id, { onDelete: 'cascade' }),
    restaurantId: uuid('restaurant_id').notNull(),
    method: text('method', { enum: PAYMENT_METHODS }).notNull(),
    status: text('status', { enum: PAYMENT_STATUSES }).notNull().default('unpaid'),
    amountDueOre: integer('amount_due_ore').notNull(),
    amountPaidOre: integer('amount_paid_ore').notNull().default(0),
    provider: text('provider'),
    providerAccountId: text('provider_account_id'),
    paidConfirmedBy: text('paid_confirmed_by', { enum: ['driver', 'cashier', 'webhook'] }),
    /** How it was collected at the door or counter (F16/F17). */
    collectionMethod: text('collection_method', { enum: PAYMENT_COLLECTION_METHODS }),
    /** Collected − due: tips (+) or short payments (−) (F17). */
    collectionDifferenceOre: integer('collection_difference_ore'),
    /** The difference needs a look (short payment, or more than rounding when tips are off). */
    needsReview: boolean('needs_review').notNull().default(false),
    /** Refunded by the restaurant outside the platform (F17); never more than paid. */
    amountRefundedOre: integer('amount_refunded_ore').notNull().default(0),
    /** F25: the PSP's charge (online methods) and the hosted session it belongs to. */
    providerPaymentId: text('provider_payment_id'),
    /** → payment_sessions (no FK object here: that module imports this one). */
    paymentSessionId: uuid('payment_session_id'),
    paidAt: timestamp('paid_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('payments_order_uq').on(t.restaurantOrderId),
    index('payments_restaurant_status_idx').on(t.restaurantId, t.status),
    uniqueIndex('payments_provider_payment_uq')
      .on(t.provider, t.providerPaymentId)
      .where(sql`${t.providerPaymentId} is not null`),
    index('payments_session_idx').on(t.paymentSessionId),
    check(
      'payments_amounts',
      sql`${t.amountDueOre} >= 0 and ${t.amountPaidOre} >= 0 and ${t.amountPaidOre} <= ${t.amountDueOre}`,
    ),
    check(
      'payments_refunds',
      sql`${t.amountRefundedOre} >= 0 and ${t.amountRefundedOre} <= ${t.amountPaidOre}`,
    ),
  ],
);

export const orderStatusHistory = pgTable(
  'order_status_history',
  {
    id: idColumn(),
    restaurantOrderId: uuid('restaurant_order_id')
      .notNull()
      .references(() => restaurantOrders.id, { onDelete: 'cascade' }),
    fromStatus: text('from_status', { enum: ORDER_STATUSES }),
    toStatus: text('to_status', { enum: ORDER_STATUSES }).notNull(),
    actorUserId: uuid('actor_user_id'),
    actorRole: text('actor_role').notNull(),
    reason: text('reason'),
    createdAt: createdAt(),
  },
  (t) => [index('order_status_history_order_idx').on(t.restaurantOrderId, t.createdAt)],
);

/** F34: one line that the restaurant removed, reduced or replaced, as the customer reads it. */
export interface OrderChangeLine {
  orderItemId: string;
  kind: 'removed' | 'reduced' | 'replaced';
  nameDa: string;
  nameEn: string | null;
  qtyBefore: number;
  qtyAfter: number;
  /** How much less the line costs now. */
  savedOre: number;
  replacement: { itemId: string; nameDa: string; nameEn: string | null } | null;
}

/**
 * F34: the restaurant could not deliver part of an order. Orders not paid yet get a lower total;
 * for orders paid online the totals stay as paid and `refund_ore` goes back through the PSP
 * (the worker, once: `refunded_at`).
 */
export const orderChanges = pgTable(
  'order_changes',
  {
    id: idColumn(),
    restaurantOrderId: uuid('restaurant_order_id')
      .notNull()
      .references(() => restaurantOrders.id, { onDelete: 'cascade' }),
    restaurantId: uuid('restaurant_id').notNull(),
    lines: jsonb('lines').$type<OrderChangeLine[]>().notNull(),
    /** What the customer saves: food minus the part of the discount that no longer applies. */
    amountOre: integer('amount_ore').notNull(),
    refundOre: integer('refund_ore').notNull().default(0),
    refundedAt: timestamp('refunded_at', { withTimezone: true }),
    actorUserId: uuid('actor_user_id'),
    actorRole: text('actor_role').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index('order_changes_order_idx').on(t.restaurantOrderId, t.createdAt),
    check('order_changes_amounts', sql`${t.amountOre} >= 0 and ${t.refundOre} >= 0`),
  ],
);
export type OrderChange = typeof orderChanges.$inferSelect;

/** Kitchen display (F19): a line ticked off as done. One row per finished line. */
export const orderItemProgress = pgTable(
  'order_item_progress',
  {
    orderItemId: uuid('order_item_id')
      .primaryKey()
      .references(() => orderItems.id, { onDelete: 'cascade' }),
    restaurantOrderId: uuid('restaurant_order_id')
      .notNull()
      .references(() => restaurantOrders.id, { onDelete: 'cascade' }),
    doneAt: timestamp('done_at', { withTimezone: true }).notNull(),
    doneBy: uuid('done_by').references(() => users.id, { onDelete: 'set null' }),
  },
  (t) => [index('order_item_progress_order_idx').on(t.restaurantOrderId)],
);

/** Per-restaurant order numbers `{prefix}-{n}`; the row is locked by the upsert that takes a number. */
export const restaurantOrderCounters = pgTable('restaurant_order_counters', {
  restaurantId: uuid('restaurant_id')
    .primaryKey()
    .references(() => restaurants.id, { onDelete: 'cascade' }),
  prefix: text('prefix').notNull(),
  nextNumber: integer('next_number').notNull(),
});

/** Phone numbers refused at checkout (COD abuse, D10). Managed by admins (F21). */
export const blockedPhones = pgTable('blocked_phones', {
  phoneE164: text('phone_e164').primaryKey(),
  reason: text('reason'),
  createdBy: uuid('created_by'),
  createdAt: createdAt(),
});

/** F25: a restaurant (staff, kitchen, drivers) never sees online orders before their payment. */
export const visibleToRestaurant = () =>
  notInArray(restaurantOrders.status, [...HIDDEN_ORDER_STATUSES]);

export type Checkout = typeof checkouts.$inferSelect;
export type RestaurantOrder = typeof restaurantOrders.$inferSelect;
export type OrderItem = typeof orderItems.$inferSelect;
export type OrderItemModifier = typeof orderItemModifiers.$inferSelect;
export type Payment = typeof payments.$inferSelect;
export type OrderItemProgress = typeof orderItemProgress.$inferSelect;

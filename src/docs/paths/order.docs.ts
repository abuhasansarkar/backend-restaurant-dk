import { HANDOVER_METHODS } from '../../config/delivery.js';
import { REFUND_METHODS } from '../../config/payments.js';
import { PAYMENT_TRANSACTION_TYPES } from '../../models/delivery.js';
import { ORDER_STATUSES } from '../../models/orders.js';
import { z } from 'zod';
import * as ov from '../../validators/order.validators.js';
import { problemResponse, registry } from '../registry.js';
import { OrderChangeSchema } from './checkout.docs.js';
import { json, route, tenantErrors } from './merchant.docs.js';

// ---------- Schemas (F14) ----------

const STATUSES = [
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
] as const;

const MerchantOrderSchema = registry.register(
  'MerchantOrder',
  z
    .object({
      id: z.uuid(),
      orderNumber: z.string().openapi({ example: 'DP-1001' }),
      status: z.enum(STATUSES),
      version: z.number().int().openapi({ description: 'Send it back with every change' }),
      fulfilment: z.enum(['delivery', 'pickup']),
      scheduledFor: z.iso.datetime().nullable(),
      scheduled: z.boolean(),
      contact: z.object({ name: z.string(), phone: z.string() }),
      address: z.record(z.string(), z.unknown()).nullable(),
      note: z.string().nullable(),
      items: z.array(z.record(z.string(), z.unknown())),
      minAge: z.number().int().nullable(),
      changes: z.array(OrderChangeSchema),
      unreadMessages: z
        .number()
        .int()
        .openapi({ description: 'F38: messages from the customer nobody here has read' }),
      totalOre: z.number().int(),
      prepMinutes: z.number().int(),
      releasedAt: z.iso.datetime().nullable().openapi({
        description: 'When it became active (scheduled orders: the alarm time)',
      }),
      escalatedAt: z.iso.datetime().nullable(),
      acceptedAt: z.iso.datetime().nullable(),
      estimatedReadyAt: z.iso.datetime().nullable(),
      estimatedDeliveryAt: z.iso.datetime().nullable(),
      readyAt: z.iso.datetime().nullable(),
      closedAt: z.iso.datetime().nullable(),
      cancelReason: z.string().nullable(),
      cancelNote: z
        .string()
        .nullable()
        .openapi({ description: 'Internal; never shown to customers' }),
      payment: z
        .object({
          method: z.string(),
          status: z.string(),
          amountDueOre: z.number().int(),
          amountPaidOre: z.number().int(),
          amountRefundedOre: z.number().int(),
          collectionMethod: z.enum(['cash', 'terminal', 'prepaid', 'mixed']).nullable(),
          collectionDifferenceOre: z
            .number()
            .int()
            .nullable()
            .openapi({ description: 'Collected − due: tips (+) or short (−)' }),
          needsReview: z.boolean(),
          paidConfirmedBy: z.enum(['driver', 'cashier', 'webhook']).nullable(),
          paidAt: z.iso.datetime().nullable(),
        })
        .nullable(),
      delivery: z
        .object({
          assignmentId: z.uuid(),
          status: z.string(),
          driver: z.object({ userId: z.uuid(), name: z.string().nullable() }),
          assignedAt: z.iso.datetime(),
          failReason: z.string().nullable(),
          handover: z.enum(HANDOVER_METHODS).nullable().openapi({
            description: 'F33: how the driver handed it over',
          }),
          idCheckedAt: z.iso.datetime().nullable().openapi({ description: 'F37' }),
        })
        .nullable()
        .openapi({ description: 'Current (or last finished) driver assignment (F16)' }),
    })
    .openapi({ description: 'Plus the receipt fields of Checkout.orders[]' }),
);

const DetailSchema = MerchantOrderSchema.extend({
  history: z.array(
    z.object({
      // Online orders start in `awaiting_payment` (F25).
      from: z.enum(ORDER_STATUSES).nullable(),
      to: z.enum(ORDER_STATUSES),
      actorRole: z.string(),
      reason: z.string().nullable(),
      at: z.iso.datetime(),
    }),
  ),
  transactions: z
    .array(
      z.object({
        id: z.uuid(),
        type: z.enum(PAYMENT_TRANSACTION_TYPES),
        amountOre: z.number().int().openapi({ description: 'Refunds are negative' }),
        terminalRef: z.string().nullable(),
        reason: z.string().nullable(),
        shiftId: z.uuid().nullable(),
        recordedBy: z.uuid().nullable(),
        createdAt: z.iso.datetime(),
      }),
    )
    .openapi({ description: 'Collections, online payments and refunds of the payment (F17, F25)' }),
  refunds: z.array(
    z.object({
      id: z.uuid(),
      amountOre: z.number().int(),
      reason: z.string(),
      handled: z.enum(['offline', 'provider']),
      method: z.enum(REFUND_METHODS).nullable(),
      recordedBy: z.uuid().nullable(),
      createdAt: z.iso.datetime(),
    }),
  ),
});

const conflict = {
  409: problemResponse(
    'ORDER_STATE_CONFLICT (stale version or a concurrent change; `current` has status and version), ORDER_TRANSITION_NOT_ALLOWED',
  ),
};
const idempotencyHeader = z.object({
  'idempotency-key': z.string().min(8).max(100).optional().openapi({
    description: 'Optional: a repeat with the same key returns the stored response',
  }),
});

const path = (
  id: Parameters<typeof route>[0],
  summary: string,
  request: Record<string, unknown>,
  ok: Record<number, unknown>,
  extra: Record<number, unknown> = {},
  description?: string,
) =>
  registry.registerPath({
    ...route(id),
    summary,
    ...(description ? { description } : {}),
    request,
    responses: { ...ok, ...extra, 404: problemResponse('NOT_FOUND'), ...tenantErrors },
  } as Parameters<typeof registry.registerPath>[0]);

path(
  'order.list',
  'Orders of the restaurant: active, scheduled or completed',
  { params: z.object({ restaurantId: z.uuid() }), query: ov.merchantOrdersQuery },
  {
    200: {
      description: 'Orders',
      ...json(z.object({ items: z.array(MerchantOrderSchema), nextCursor: z.string().nullable() })),
    },
  },
  {},
  'active: unfinished and released, oldest first (complete list). scheduled: waiting for their alarm time (scheduled_for − prep − 10 min). completed: finished, newest first, 50 per page. Filters (any status, combined with AND): `from`/`to` (placement time), `q` (order number or customer name, partial and case-insensitive, or the exact phone in any Danish spelling), `fulfilment` and `payment` (comma-separated methods). Real-time: join `restaurant:{id}` on the /rt socket namespace and refetch this list on every (re)connect.',
);
path(
  'order.get',
  'One order with items, payment and status history',
  { params: ov.merchantOrderParams },
  { 200: { description: 'Order', ...json(DetailSchema) } },
);
path(
  'order.accept',
  'Accept with a prep time (5–120 min)',
  { params: ov.merchantOrderParams, headers: idempotencyHeader, body: json(ov.acceptOrderBody) },
  { 200: { description: 'Accepted', ...json(DetailSchema) } },
  conflict,
  'Sets the estimated ready time (and delivery time). Scheduled orders are planned for their slot. Two devices accepting at once: one wins, the other gets 409 with the current state.',
);
path(
  'order.reject',
  'Reject with a reason',
  { params: ov.merchantOrderParams, headers: idempotencyHeader, body: json(ov.rejectOrderBody) },
  { 200: { description: 'Rejected', ...json(DetailSchema) } },
  conflict,
  'The unpaid payment is cancelled and the customer is told (socket event; SMS with F18).',
);
path(
  'order.status',
  'Move on: preparing, ready, picked up, or cancel',
  { params: ov.merchantOrderParams, headers: idempotencyHeader, body: json(ov.orderStatusBody) },
  { 200: { description: 'Updated', ...json(DetailSchema) } },
  {
    ...conflict,
    400: problemResponse('VALIDATION_FAILED, REASON_REQUIRED'),
    422: problemResponse('ID_CHECK_REQUIRED (F37: picked_up of a 16+/18+ order needs idChecked)'),
  },
  'preparing/ready: order.status.write. picked_up (pickup orders, then completed at once): also order.handover. cancelled_by_restaurant (accepted or preparing, reason required): also order.cancel. Out for delivery and delivered: the driver app (/api/v1/delivery, F16).',
);

path(
  'order.change',
  'Remove, lower or replace items of an order (F34)',
  { params: ov.merchantOrderParams, headers: idempotencyHeader, body: json(ov.changeOrderBody) },
  { 200: { description: 'Changed', ...json(DetailSchema) } },
  {
    409: problemResponse(
      'ORDER_STATE_CONFLICT (stale version), ORDER_NOT_CHANGEABLE (the food has left), ORDER_ALREADY_PAID (paid at the counter)',
    ),
    422: problemResponse(
      'ORDER_CHANGE_EMPTY (reject or cancel instead), ORDER_CHANGE_QTY (`max`), ORDER_CHANGE_COMBO, REPLACEMENT_UNAVAILABLE (`reason`), CUSTOMER_AGREEMENT_REQUIRED',
    ),
  },
  'From placement until the food leaves. `qty: 0` removes a line; `replacement` puts another dish in its place at the lower of the two prices, after the customer agreed. The price never rises. Unpaid orders get a lower total; for orders paid online the difference is refunded. The customer is told.',
);

registry.registerPath({
  method: 'post',
  path: '/api/v1/orders/{orderId}/cancel',
  tags: ['Checkout'],
  summary: 'Cancel my order (before the restaurant accepts it)',
  description:
    'The customer, or the guest whose verified phone placed it. Accepted orders cannot be cancelled here (409). Real-time: join `checkout:{checkoutId}` on the /rt socket namespace for `order.updated` events.',
  request: { params: ov.orderParams, body: json(ov.customerCancelBody) },
  responses: {
    200: { description: 'Cancelled', ...json(z.record(z.string(), z.unknown())) },
    401: problemResponse('UNAUTHORIZED'),
    404: problemResponse('NOT_FOUND'),
    ...conflict,
  },
});

registry.registerPath({
  method: 'post',
  path: '/api/v1/admin/orders/{orderId}/cancel',
  tags: ['Admin'],
  summary: 'Cancel any unfinished order (support, audited)',
  request: { params: ov.orderParams, body: json(ov.adminCancelBody) },
  responses: {
    200: { description: 'Cancelled', ...json(DetailSchema) },
    401: problemResponse('UNAUTHORIZED'),
    403: problemResponse('FORBIDDEN'),
    404: problemResponse('NOT_FOUND'),
    ...conflict,
  },
});

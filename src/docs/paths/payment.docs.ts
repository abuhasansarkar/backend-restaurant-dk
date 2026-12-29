import { REFUND_METHODS } from '../../config/payments.js';
import { z } from 'zod';
import * as ov from '../../validators/order.validators.js';
import * as pv from '../../validators/payment.validators.js';
import { problemResponse, registry } from '../registry.js';
import { json, route, tenantErrors } from './merchant.docs.js';

// ---------- Schemas (F17) ----------

const ShiftCashSchema = registry.register(
  'ShiftCash',
  z.object({
    id: z.uuid(),
    restaurantId: z.uuid(),
    driver: z.object({ userId: z.uuid(), name: z.string().nullable() }),
    status: z.enum(['open', 'ended', 'reconciled']),
    startedAt: z.iso.datetime(),
    endedAt: z.iso.datetime().nullable(),
    startedBy: z.enum(['driver', 'auto']),
    endedBy: z.string().nullable().openapi({ description: 'driver · deactivated · auto' }),
    collections: z.number().int(),
    terminalOre: z.number().int(),
    cash: z.object({
      expectedOre: z.number().int().openapi({
        description: 'Σ cash collections; live until reconciled, then frozen',
      }),
      handedInOre: z.number().int().nullable(),
      differenceOre: z.number().int().nullable().openapi({ description: 'handed in − expected' }),
      adjustmentsOre: z.number().int(),
      adjustedDifferenceOre: z.number().int().nullable(),
    }),
    needsReview: z.boolean(),
    reconciledAt: z.iso.datetime().nullable(),
    reconciledBy: z.uuid().nullable(),
    note: z.string().nullable(),
  }),
);

const ShiftDetailSchema = ShiftCashSchema.extend({
  transactions: z.array(
    z.object({
      id: z.uuid(),
      type: z.enum(['cash_collection', 'terminal_collection', 'refund_offline', 'adjustment']),
      amountOre: z.number().int(),
      terminalRef: z.string().nullable(),
      reason: z.string().nullable(),
      order: z.object({ id: z.uuid(), orderNumber: z.string().nullable() }).nullable(),
      recordedBy: z.uuid().nullable(),
      createdAt: z.iso.datetime(),
    }),
  ),
});

export const RefundSchema = registry.register(
  'Refund',
  z.object({
    id: z.uuid(),
    orderId: z.uuid(),
    amountOre: z.number().int(),
    reason: z.string(),
    handled: z.enum(['offline', 'provider']).openapi({
      description:
        '`offline`: paid back by the restaurant itself; `provider`: through the payment provider (online orders, F25)',
    }),
    method: z.enum(REFUND_METHODS).nullable().openapi({
      description: 'How an offline refund was paid back (P07); null when not stated or provider',
    }),
    recordedBy: z.uuid().nullable(),
    createdAt: z.iso.datetime(),
  }),
);

const amountsByStatus = z.object({
  count: z.number().int(),
  amountDueOre: z.number().int(),
  amountPaidOre: z.number().int(),
});

const SummarySchema = registry.register(
  'PaymentSummary',
  z.object({
    from: z.iso.date(),
    to: z.iso.date(),
    orders: z.number().int(),
    byStatus: z.record(z.string(), amountsByStatus),
    paidOre: z.number().int(),
    refundedOre: z.number().int(),
    netOre: z.number().int().openapi({ description: 'paid − refunded' }),
    outstandingOre: z.number().int().openapi({ description: 'Unpaid (still to collect)' }),
    uncollectedOre: z.number().int().openapi({ description: 'Failed deliveries, closed' }),
    collected: z.object({
      cashOre: z.number().int(),
      terminalOre: z.number().int(),
      totalOre: z.number().int(),
    }),
    tipsOre: z.number().int(),
    shortOre: z.number().int().openapi({ description: 'Σ short payments (negative)' }),
    needsReview: z.number().int(),
    commissionOre: z.literal(0).openapi({ description: 'Always 0: no marketplace commission' }),
  }),
);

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
    responses: { ...ok, 404: problemResponse('NOT_FOUND'), ...tenantErrors, ...extra },
  } as Parameters<typeof registry.registerPath>[0]);

const orderJson = json(z.record(z.string(), z.unknown()));

path(
  'payment.markPaid',
  'Paid at the counter (cash, terminal or split)',
  { params: ov.merchantOrderParams, headers: idempotencyHeader, body: json(pv.markPaidBody) },
  {
    200: {
      description: 'The order (MerchantOrder with history, transactions and refunds)',
      ...orderJson,
    },
  },
  {
    409: problemResponse(
      'PAYMENT_STATE_CONFLICT (already paid, cancelled, online, not accepted yet, or a driver holds the order)',
    ),
  },
  'Pickup orders: cashier, manager or owner. Delivery orders only as a correction with `payment.manage` (manager, owner) when no driver holds them, e.g. a failed delivery the customer paid later (`uncollected` → `paid`). A difference from the amount due is stored; tips are accepted, short payments flagged. No customer request can mark a payment paid.',
);
path(
  'payment.refund',
  'Refund an order (offline record, or through the payment provider for online orders)',
  { params: ov.merchantOrderParams, headers: idempotencyHeader, body: json(pv.refundBody) },
  {
    201: {
      description: 'Recorded',
      ...json(z.object({ refund: RefundSchema, order: z.record(z.string(), z.unknown()) })),
    },
  },
  {
    409: problemResponse(
      'PAYMENT_STATE_CONFLICT (not paid), REFUND_EXCEEDS_PAID (`refundableOre`), PAYMENT_NOT_ONLINE',
    ),
  },
  'Cash and terminal orders: a record only, the money is returned outside the platform. Online-paid orders (F25): refunded through the payment provider on the restaurant’s own account (502 PAYMENT_PROVIDER_ERROR if it cannot be reached; retry with the same key). Several partial refunds are allowed up to the amount paid; the payment becomes `partially_refunded` or `refunded`. Audited.',
);
path(
  'payment.shifts',
  'Driver shifts with their cash (a day, open ones, or the ones to reconcile)',
  { params: z.object({ restaurantId: z.uuid() }), query: pv.shiftsQuery },
  { 200: { description: 'Shifts', ...json(z.object({ items: z.array(ShiftCashSchema) })) } },
  {},
  '`all` and `reconciled` use `date` (Copenhagen, default today); `open` and `to_reconcile` cover every day.',
);
path(
  'payment.shift',
  'One shift with every collection and adjustment',
  { params: pv.shiftParams },
  { 200: { description: 'Shift', ...json(ShiftDetailSchema) } },
);
path(
  'payment.reconcile',
  'Count the cash a driver hands in (locks the shift)',
  { params: pv.shiftParams, body: json(pv.reconcileBody) },
  { 200: { description: 'Reconciled', ...json(ShiftDetailSchema) } },
  {
    409: problemResponse(
      'SHIFT_OPEN (the driver has not ended it), SHIFT_LOCKED (already reconciled)',
    ),
  },
  'Expected = the cash collected in the shift. The difference is stored and the shift is locked; later corrections are owner adjustments. Audited.',
);
path(
  'payment.adjust',
  'Correct a reconciled shift (owner)',
  { params: pv.shiftParams, body: json(pv.adjustmentBody) },
  { 201: { description: 'Adjusted', ...json(ShiftDetailSchema) } },
  { 409: problemResponse('SHIFT_NOT_RECONCILED') },
  '+ more cash handed in after all; − a correction the other way. Counts towards `adjustedDifferenceOre`. Audited.',
);
path(
  'payment.summary',
  'Paid, unpaid, uncollected and refunded amounts',
  { params: z.object({ restaurantId: z.uuid() }), query: pv.summaryQuery },
  { 200: { description: 'Summary', ...json(SummarySchema) } },
  {},
  'Orders placed between `from` and `to` (Copenhagen dates, inclusive, at most 31 days; one date = that day; none = today).',
);
registry.registerPath({
  ...route('payment.export'),
  summary: 'CSV export for the accountant (one row per order)',
  description:
    'Same range as the summary. Danish spreadsheet format: `;` separated, decimal comma, UTF-8 with BOM, Copenhagen local times; Danish headers and values unless `lang=en`. Sent as a download (`Content-Disposition`).',
  request: { params: z.object({ restaurantId: z.uuid() }), query: pv.exportQuery },
  responses: {
    200: {
      description: 'CSV file',
      content: { 'text/csv': { schema: z.string().openapi({ format: 'binary' }) } },
    },
    400: problemResponse('VALIDATION_FAILED'),
    404: problemResponse('NOT_FOUND'),
    ...tenantErrors,
  },
} as Parameters<typeof registry.registerPath>[0]);

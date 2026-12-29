import { z } from 'zod';
import { ASSIGNMENT_STATUSES, FAIL_REASONS, HANDOVER_METHODS } from '../../config/delivery.js';
import * as dv from '../../validators/delivery.validators.js';
import * as ov from '../../validators/order.validators.js';
import { problemResponse, registry } from '../registry.js';
import { json, route, tenantErrors } from './merchant.docs.js';

// ---------- Schemas (F16) ----------

const ShiftSchema = registry.register(
  'DriverShift',
  z.object({
    id: z.uuid(),
    restaurantId: z.uuid(),
    startedAt: z.iso.datetime(),
    endedAt: z.iso.datetime().nullable(),
  }),
);

const TaskSchema = registry.register(
  'DeliveryTask',
  z.object({
    id: z.uuid(),
    status: z.enum(ASSIGNMENT_STATUSES),
    version: z.number().int().openapi({ description: 'Send it with offline-queued steps' }),
    restaurant: z.object({ id: z.uuid(), name: z.string() }),
    order: z.object({
      id: z.uuid(),
      orderNumber: z.string(),
      status: z.string(),
      note: z.string().nullable(),
      minAge: z.number().int().nullable().openapi({
        description: 'F37: check ID and send `idChecked: true` with complete',
      }),
      totalOre: z.number().int(),
      estimatedReadyAt: z.iso.datetime().nullable(),
      estimatedDeliveryAt: z.iso.datetime().nullable(),
      scheduledFor: z.iso.datetime().nullable(),
      items: z.array(
        z.object({
          name: z.string(),
          variant: z.string().nullable(),
          qty: z.number().int(),
          options: z.array(z.string()),
        }),
      ),
    }),
    customer: z.object({
      name: z.string(),
      phone: z.string().openapi({ description: 'Masked once the delivery is finished' }),
    }),
    address: z
      .record(z.string(), z.unknown())
      .nullable()
      .openapi({ description: 'Street only, 24 h after the delivery finished' }),
    navigation: z
      .object({ google: z.url(), apple: z.url() })
      .nullable()
      .openapi({ description: 'Maps deep links while the delivery is active' }),
    payment: z
      .object({
        method: z.string(),
        status: z.string(),
        amountDueOre: z.number().int(),
        collectionMethod: z.enum(['cash', 'terminal', 'prepaid']).nullable(),
        collectedDifferenceOre: z.number().int().nullable(),
      })
      .nullable(),
    pinRequired: z
      .boolean()
      .openapi({ description: 'F33: the customer has a PIN to tell at the door' }),
    pinLocked: z.boolean().openapi({ description: 'Five wrong PINs: use another hand-over' }),
    handover: z.enum(HANDOVER_METHODS).nullable(),
    assignedAt: z.iso.datetime(),
    acceptedAt: z.iso.datetime().nullable(),
    pickedUpAt: z.iso.datetime().nullable(),
    outForDeliveryAt: z.iso.datetime().nullable(),
    deliveredAt: z.iso.datetime().nullable(),
    failedAt: z.iso.datetime().nullable(),
    failReason: z.enum(FAIL_REASONS).nullable(),
    unassignedAt: z.iso.datetime().nullable(),
  }),
);

const AssignmentSchema = z.object({
  id: z.uuid(),
  orderId: z.uuid(),
  driverUserId: z.uuid(),
  status: z.enum(ASSIGNMENT_STATUSES),
  version: z.number().int(),
  shiftId: z.uuid().nullable(),
  assignedAt: z.iso.datetime(),
  unassignedAt: z.iso.datetime().nullable(),
});

const idempotencyHeader = z.object({
  'idempotency-key': z.string().min(8).max(100).optional().openapi({
    description: 'Optional (offline queue): a repeat with the same key returns the stored answer',
  }),
});
const driverErrors = {
  401: problemResponse('UNAUTHORIZED'),
  403: problemResponse('FORBIDDEN (no driver role), MERCHANT_SUSPENDED'),
  404: problemResponse('NOT_FOUND (not your delivery)'),
};
const stepConflict = {
  409: problemResponse(
    'ASSIGNMENT_STATE_CONFLICT (`current` has status and version), ORDER_NOT_READY, ORDER_STATE_CONFLICT',
  ),
};

const driverPath = (
  method: 'get' | 'post',
  path: string,
  summary: string,
  request: Record<string, unknown>,
  ok: Record<number, unknown>,
  extra: Record<number, unknown> = {},
  description?: string,
) =>
  registry.registerPath({
    method,
    path: `/api/v1/delivery${path}`,
    tags: ['Delivery'],
    summary,
    ...(description ? { description } : {}),
    'x-permissions': ['delivery.own'],
    request,
    responses: { ...ok, ...driverErrors, ...extra },
  } as Parameters<typeof registry.registerPath>[0]);

const taskOk = { 200: { description: 'The task', ...json(TaskSchema) } };
const step = {
  params: dv.taskParams,
  headers: idempotencyHeader,
  body: json(dv.taskStepBody),
};

driverPath(
  'post',
  '/shifts/start',
  'Start my shift in a restaurant',
  { body: json(dv.startShiftBody) },
  {
    201: { description: 'Started', ...json(ShiftSchema) },
    200: { description: 'Already open', ...json(ShiftSchema) },
  },
);
driverPath(
  'get',
  '/shifts/current',
  'My open shifts',
  {},
  { 200: { description: 'Shifts', ...json(z.object({ items: z.array(ShiftSchema) })) } },
);
driverPath(
  'post',
  '/shifts/{shiftId}/end',
  'End my shift',
  { params: dv.shiftParams },
  { 200: { description: 'Ended', ...json(ShiftSchema) } },
  { 409: problemResponse('ACTIVE_TASKS (finish or hand back your deliveries first)') },
);
driverPath(
  'get',
  '/tasks',
  'My deliveries: active, or history (50 per page)',
  { query: dv.taskListQuery },
  {
    200: {
      description: 'Tasks',
      ...json(z.object({ items: z.array(TaskSchema), nextBefore: z.iso.datetime().nullable() })),
    },
  },
  {},
  'Real-time: the /rt socket joins your personal room automatically; `delivery.assigned`, `delivery.updated` and `delivery.unassigned` arrive there. Refetch on every (re)connect.',
);
driverPath('get', '/tasks/{taskId}', 'One of my deliveries', { params: dv.taskParams }, taskOk);
driverPath('post', '/tasks/{taskId}/accept', 'Accept the delivery', step, taskOk, stepConflict);
driverPath(
  'post',
  '/tasks/{taskId}/picked-up',
  'Picked up at the restaurant (the order must be ready)',
  step,
  taskOk,
  stepConflict,
);
driverPath(
  'post',
  '/tasks/{taskId}/out-for-delivery',
  'On the way (the customer is told)',
  step,
  taskOk,
  stepConflict,
);
driverPath(
  'post',
  '/tasks/{taskId}/complete',
  'Delivered, with how the customer paid',
  { params: dv.taskParams, headers: idempotencyHeader, body: json(dv.completeTaskBody) },
  taskOk,
  {
    409: problemResponse(
      'ASSIGNMENT_STATE_CONFLICT (`current` has status and version), ORDER_NOT_READY, ORDER_STATE_CONFLICT, DELIVERY_PIN_LOCKED (five wrong PINs)',
    ),
    400: problemResponse('VALIDATION_FAILED, COLLECTION_REQUIRED'),
    422: problemResponse('DELIVERY_PIN_INVALID (`attemptsLeft`), ID_CHECK_REQUIRED (`minAge`)'),
  },
  'Cash or terminal (with `terminalRef`) for unpaid orders, or `collections` for a split (part cash, part card); `prepaid` with 0 for orders paid online. More than due is a tip; less is flagged for review (cash within 25 øre is rounding). The collection belongs to your open shift (one is opened if needed) for the cash count. The order completes. F33: `handover` says how it was handed over; with `pin` the driver sends the 4 digits the customer told them.',
);
driverPath(
  'post',
  '/tasks/{taskId}/fail',
  'Could not deliver (reason; a note for "other")',
  { params: dv.taskParams, headers: idempotencyHeader, body: json(dv.failTaskBody) },
  taskOk,
  stepConflict,
  'The order becomes delivery_failed; the restaurant retries or closes it.',
);

// ---------- merchant side ----------

const mPath = (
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

const orderOk = {
  200: {
    description: 'The order (MerchantOrder with history)',
    ...json(z.record(z.string(), z.unknown())),
  },
};

mPath(
  'delivery.drivers',
  'Drivers of the restaurant (shift state, current load)',
  { params: dv.restaurantDriversParams, query: dv.driversQuery },
  {
    200: {
      description: 'Drivers',
      ...json(
        z.object({
          items: z.array(
            z.object({
              userId: z.uuid(),
              firstName: z.string().nullable(),
              lastName: z.string().nullable(),
              phone: z.string().nullable(),
              onShift: z.boolean(),
              shiftStartedAt: z.iso.datetime().nullable(),
              activeTasks: z.number().int(),
            }),
          ),
        }),
      ),
    },
  },
);
mPath(
  'delivery.assign',
  'Assign (or re-assign) a delivery order to a driver',
  { params: ov.merchantOrderParams, body: json(dv.assignBody) },
  {
    200: {
      description: 'Assigned',
      ...json(
        z.object({
          assignment: AssignmentSchema,
          warnings: z.array(z.enum(['DRIVER_NOT_ON_SHIFT'])),
        }),
      ),
    },
  },
  { 409: problemResponse('ORDER_NOT_ASSIGNABLE') },
  'Delivery orders that are accepted, preparing or ready. Re-assigning works until the driver leaves with the food. A driver without an open shift gets the order with a warning.',
);
mPath(
  'delivery.unassign',
  'Take the delivery back from the driver (before it leaves)',
  { params: ov.merchantOrderParams },
  { 200: { description: 'Unassigned', ...json(AssignmentSchema) } },
  { 409: problemResponse('ORDER_NOT_ASSIGNABLE') },
);
mPath(
  'delivery.retry',
  'After a failed delivery: try again (back to ready)',
  { params: ov.merchantOrderParams, body: json(dv.resolveBody) },
  orderOk,
  { 409: problemResponse('ORDER_TRANSITION_NOT_ALLOWED, ORDER_STATE_CONFLICT') },
);
mPath(
  'delivery.close',
  'After a failed delivery: close it (payment uncollected)',
  { params: ov.merchantOrderParams, body: json(dv.resolveBody) },
  orderOk,
  { 409: problemResponse('ORDER_NOT_FAILED, ORDER_STATE_CONFLICT') },
  'No answer or refused counts as a no-show for the customer (COD limits).',
);

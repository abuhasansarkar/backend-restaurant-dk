import { z } from 'zod';
import { KITCHEN_STATUS_TARGETS } from '../../config/kitchen.js';
import { ORDER_STATUSES } from '../../models/orders.js';
import * as kv from '../../validators/kitchen.validators.js';
import * as ov from '../../validators/order.validators.js';
import { problemResponse, registry } from '../registry.js';
import { json, route, tenantErrors } from './merchant.docs.js';

// ---------- Schemas (F19) ----------

const named = z.object({ name: z.string(), nameEn: z.string().nullable() });
const allergen = z.object({ code: z.string(), level: z.enum(['contains', 'may_contain']) });

const KitchenTicketSchema = registry.register(
  'KitchenTicket',
  z
    .object({
      id: z.uuid(),
      orderNumber: z.string(),
      fulfilment: z.enum(['delivery', 'pickup']),
      status: z.enum(ORDER_STATUSES),
      version: z.number().int(),
      scheduledFor: z.iso.datetime().nullable(),
      placedAt: z.iso.datetime(),
      releasedAt: z.iso.datetime().nullable(),
      acceptedAt: z.iso.datetime().nullable(),
      readyAt: z.iso.datetime().nullable(),
      prepMinutes: z.number().int(),
      dueAt: z.iso.datetime().nullable().openapi({
        description:
          'Accepted: the promised ready time. Placed: the scheduled time, else release + quoted prep time. Ready: when it became ready.',
      }),
      warnAt: z.iso.datetime().nullable().openapi({
        description: 'Amber from here (80 % of the prep time); red after `dueAt`.',
      }),
      note: z.string().nullable().openapi({ description: "The customer's note for the kitchen" }),
      minAge: z.number().int().nullable().openapi({ description: 'F37: 16+/18+ order' }),
      items: z.array(
        z.object({
          id: z.uuid(),
          qty: z.number().int(),
          name: z.string(),
          nameEn: z.string().nullable(),
          variant: named.nullable(),
          modifiers: z.array(named),
          components: z
            .array(
              z.object({
                slot: z.string(),
                slotEn: z.string().nullable(),
                qty: z.number().int(),
                name: z.string(),
                nameEn: z.string().nullable(),
                variant: named.nullable(),
              }),
            )
            .openapi({ description: 'F28: what goes into a combo, per slot (empty for items)' }),
          note: z.string().nullable(),
          allergens: z.array(allergen),
          forName: z.string().nullable().openapi({ description: 'F39: write it on the bag' }),
          minAge: z.number().int().nullable(),
          doneAt: z.iso.datetime().nullable(),
        }),
      ),
      allergens: z
        .array(allergen)
        .openapi({ description: 'Every allergen on the ticket, strongest level' }),
      cancelled: z
        .object({
          reason: z.string().nullable(),
          at: z.iso.datetime().nullable(),
          ackRequired: z.literal(true),
        })
        .nullable()
        .openapi({ description: 'Set while a cancelled ticket waits for a tap on Acknowledge' }),
    })
    .openapi({
      description:
        'What the kitchen needs and nothing more: no customer name, phone or address, no prices. Also the print payload.',
    }),
);

const ticketOk = { 200: { description: 'The ticket', ...json(KitchenTicketSchema) } };
const errors = {
  404: problemResponse('NOT_FOUND'),
  ...tenantErrors,
  403: problemResponse('FORBIDDEN, MERCHANT_SUSPENDED, DEVICE_NOT_ALLOWED (other routes)'),
};
const conflict = (codes: string) => ({ 409: problemResponse(codes) });

const doc = (
  id: Parameters<typeof route>[0],
  summary: string,
  request: Record<string, unknown>,
  responses: Record<number, unknown>,
  description?: string,
) =>
  registry.registerPath({
    ...route(id),
    tags: ['Kitchen'],
    summary,
    ...(description ? { description } : {}),
    request,
    responses: { ...responses, ...errors },
  } as Parameters<typeof registry.registerPath>[0]);

doc(
  'kitchen.queue',
  'The kitchen queue: what to cook now, by due time',
  { params: ov.restaurantOrdersParams },
  {
    200: {
      description: 'Tickets',
      ...json(z.object({ serverTime: z.iso.datetime(), tickets: z.array(KitchenTicketSchema) })),
    },
  },
  'Released orders that are placed, accepted or preparing; ready orders for 10 minutes; orders cancelled after acceptance until acknowledged (first). Then by `dueAt`. Colour late tickets from `warnAt`/`dueAt` against `serverTime`. Live: join the socket room `kitchen:{restaurantId}` (`order.placed`, `order.accepted` with `autoPrint`, `order.updated`, `order.cancelled` with `ackRequired`, `kitchen.item_done`, `kitchen.item_undone`, `kitchen.acknowledged`) and refetch this queue on every (re)connect. Kitchen screen logins can use only the kitchen routes, the menu (read, sold out) and their restaurant.',
);
doc(
  'kitchen.ticket',
  'One ticket (print payload; any order of the restaurant, for reprints)',
  { params: kv.kitchenOrderParams },
  ticketOk,
);
doc(
  'kitchen.accept',
  'Accept with a prep time (F14 rules), answered with the ticket',
  { params: kv.kitchenOrderParams, body: json(ov.acceptOrderBody) },
  { ...ticketOk, ...conflict('ORDER_STATE_CONFLICT, ORDER_TRANSITION_NOT_ALLOWED') },
);
doc(
  'kitchen.status',
  `Bump: ${KITCHEN_STATUS_TARGETS.join(' or ')} (F14 rules), answered with the ticket`,
  { params: kv.kitchenOrderParams, body: json(kv.kitchenStatusBody) },
  { ...ticketOk, ...conflict('ORDER_STATE_CONFLICT, ORDER_TRANSITION_NOT_ALLOWED') },
  'Handover and cancelling stay at the counter (`POST …/orders/{orderId}/status`).',
);
doc(
  'kitchen.itemDone',
  'Tick a line off (repeating keeps the first time)',
  { params: kv.kitchenItemParams },
  { ...ticketOk, ...conflict('KITCHEN_ORDER_NOT_ACTIVE (not accepted or preparing)') },
);
doc(
  'kitchen.itemUndone',
  'Untick a line',
  { params: kv.kitchenItemParams },
  { ...ticketOk, ...conflict('KITCHEN_ORDER_NOT_ACTIVE') },
);
doc(
  'kitchen.acknowledge',
  'Acknowledge a cancelled ticket (it leaves every screen)',
  { params: kv.kitchenOrderParams },
  { ...ticketOk, ...conflict('KITCHEN_NOT_CANCELLED') },
);

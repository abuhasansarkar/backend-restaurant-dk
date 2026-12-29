import { z } from 'zod';
import { ORDER_CHAT_OPEN_HOURS } from '../../config/messages.js';
import { MESSAGE_SENDERS } from '../../models/messages.js';
import type { MerchantRouteId } from '../../routes/merchant/merchant-route-table.js';
import { orderMessageBody } from '../../validators/message.validators.js';
import { merchantOrderParams, orderParams } from '../../validators/order.validators.js';
import { problemResponse, registry } from '../registry.js';
import { json, route, tenantErrors } from './merchant.docs.js';

// ---------- F38: the chat about an order ----------

const ConversationSchema = registry.register(
  'OrderConversation',
  z.object({
    open: z.boolean().openapi({ description: 'Messages can be sent' }),
    closesAt: z.iso
      .datetime()
      .nullable()
      .openapi({
        description: `${ORDER_CHAT_OPEN_HOURS} h after the order ended; null while it is in progress`,
      }),
    items: z
      .array(
        z.object({
          id: z.uuid(),
          from: z.enum(MESSAGE_SENDERS),
          text: z.string(),
          sentAt: z.iso.datetime(),
          readAt: z.iso.datetime().nullable(),
        }),
      )
      .openapi({ description: 'Oldest first; the newest 200' }),
  }),
);
const ok = { description: 'The conversation', ...json(ConversationSchema) };
const about =
  'Reading marks the other side’s messages as read. Real-time: `order.message` in the `checkout:{id}` and `restaurant:{id}` rooms (ids only; load the conversation again).';

registry.registerPath({
  method: 'get',
  path: '/api/v1/orders/{orderId}/messages',
  tags: ['Checkout'],
  summary: 'My conversation with the restaurant about an order',
  description: `The customer, or the guest whose verified phone placed it. ${about}`,
  request: { params: orderParams },
  responses: { 200: ok, 401: problemResponse('UNAUTHORIZED'), 404: problemResponse('NOT_FOUND') },
});
registry.registerPath({
  method: 'post',
  path: '/api/v1/orders/{orderId}/messages',
  tags: ['Checkout'],
  summary: 'Write to the restaurant about an order',
  request: { params: orderParams, body: json(orderMessageBody) },
  responses: {
    201: ok,
    401: problemResponse('UNAUTHORIZED'),
    404: problemResponse('NOT_FOUND'),
    409: problemResponse('ORDER_CHAT_CLOSED (the order ended more than 24 h ago)'),
    429: problemResponse('RATE_LIMITED'),
  },
});

const doc = (
  id: MerchantRouteId,
  summary: string,
  request: Record<string, unknown>,
  responses: Record<number, unknown>,
) =>
  registry.registerPath({
    ...route(id),
    summary,
    description: `Owners, managers and cashiers. Closed conversations are empty here (the customer’s data is hidden after 24 h). ${about}`,
    request: { params: merchantOrderParams, ...request },
    responses: { ...responses, 404: problemResponse('NOT_FOUND'), ...tenantErrors },
  } as Parameters<typeof registry.registerPath>[0]);
doc('orderMessage.list', 'The conversation with the customer of an order', {}, { 200: ok });
doc(
  'orderMessage.send',
  'Write to the customer of an order',
  { body: json(orderMessageBody) },
  {
    201: ok,
    409: problemResponse('ORDER_CHAT_CLOSED'),
    429: problemResponse('RATE_LIMITED'),
  },
);

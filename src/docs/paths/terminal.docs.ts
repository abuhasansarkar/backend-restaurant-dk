import { z } from 'zod';
import { MATCH_TYPES, MATCH_WINDOW_MINUTES, TERMINAL_TX_PAGE_SIZE } from '../../config/pos.js';
import {
  SANDBOX_SIGNATURE_HEADER,
  TERMINAL_TX_METHODS,
  TERMINAL_TX_STATUSES,
} from '../../integrations/pos/terminal-provider.js';
import * as tv from '../../validators/terminal.validators.js';
import { problemResponse, registry } from '../registry.js';
import { json, PosDeviceSchema, route, tenantErrors } from './merchant.docs.js';

// ---------- POS terminal integration (F24) ----------

const notFound = { 404: problemResponse('NOT_FOUND') };

const MatchSchema = z
  .object({
    paymentId: z.uuid(),
    orderId: z.uuid(),
    orderNumber: z.string(),
    type: z.enum(MATCH_TYPES),
    matchedBy: z.uuid().nullable().openapi({ description: 'null when matched automatically' }),
    matchedAt: z.iso.datetime(),
  })
  .nullable();

const TerminalTxSchema = registry.register(
  'TerminalTransaction',
  z.object({
    id: z.uuid(),
    provider: z.string(),
    providerTxId: z.string(),
    terminalId: z.string(),
    amountOre: z.number().int(),
    currency: z.literal('DKK'),
    method: z.enum(TERMINAL_TX_METHODS),
    status: z.enum(TERMINAL_TX_STATUSES),
    occurredAt: z.iso.datetime(),
    reference: z.string().nullable(),
    maskedPan: z.string().nullable(),
    source: z.enum(['webhook', 'import']),
    autoMatch: z
      .boolean()
      .openapi({ description: 'false after someone unmatched it: only people match it then' }),
    match: MatchSchema,
    suggestions: z
      .array(
        z.object({
          paymentId: z.uuid(),
          orderId: z.uuid(),
          orderNumber: z.string(),
          openOre: z.number().int(),
          recordedAt: z.iso.datetime(),
        }),
      )
      .optional()
      .openapi({
        description:
          'Open approved transactions only (list): orders with at least this much terminal payment not yet confirmed, recorded within 3 hours; the same amount first.',
      }),
  }),
);

registry.registerPath({
  method: 'post',
  path: '/api/v1/webhooks/pos/{provider}',
  tags: ['Webhooks'],
  summary: 'Terminal vendor webhook',
  description: `Transactions pushed by the terminal vendor. The body is checked byte for byte by the vendor's adapter (signature); unknown providers answer 404. Transactions of terminals no merchant connected are ignored. The same transaction twice (webhook and import) is stored once; a later status (refunded) updates it, and a refunded transaction that was matched flags its payment for review. Open transactions are matched right away.

Until the vendor is chosen, development uses the sandbox adapter (provider \`default\`, \`POS_SANDBOX_WEBHOOK_SECRET\`): header \`${SANDBOX_SIGNATURE_HEADER}: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">\`, at most 5 minutes old; body \`{"transactions": [{id, terminalId, amountOre, method, status, occurredAt, reference?, maskedPan?}]}\`.`,
  request: {
    params: tv.webhookParams,
    body: {
      description: 'The sandbox format; real vendors send their own (their adapter reads it).',
      ...json(
        z.object({
          transactions: z
            .array(
              z.object({
                id: z.string().openapi({ description: 'The vendor transaction id' }),
                terminalId: z.string(),
                amountOre: z.number().int(),
                currency: z.literal('DKK').optional(),
                method: z.enum(TERMINAL_TX_METHODS).optional(),
                status: z.enum(TERMINAL_TX_STATUSES),
                occurredAt: z.iso.datetime(),
                reference: z.string().optional(),
                maskedPan: z.string().optional(),
              }),
            )
            .max(500),
        }),
      ),
    },
  },
  responses: {
    200: {
      description: 'Received',
      ...json(
        z.object({
          received: z.number().int(),
          stored: z.number().int(),
          updated: z.number().int(),
          ignored: z.number().int(),
          matched: z.number().int(),
        }),
      ),
    },
    401: problemResponse('WEBHOOK_REJECTED'),
    ...notFound,
    429: problemResponse('RATE_LIMITED'),
  },
});

registry.registerPath({
  ...route('pos.connect'),
  summary: 'Connect a terminal to the vendor integration',
  description:
    'Owner only, for a verified terminal. Stores the vendor terminal id (transactions are routed by it), the restaurant it is used in, and optionally vendor credentials (encrypted; never shown again). Calling it again changes the connection. Transactions are imported every 10 minutes and pushed by webhooks.',
  request: { params: tv.posDeviceParams, body: json(tv.connectBody) },
  responses: {
    200: { description: 'Connected', ...json(PosDeviceSchema) },
    400: problemResponse('VALIDATION_FAILED, POS_CREDENTIALS_INVALID'),
    ...tenantErrors,
    ...notFound,
    409: problemResponse(
      'POS_DEVICE_NOT_VERIFIED, POS_PROVIDER_UNSUPPORTED, POS_DEVICE_NO_RESTAURANT, TERMINAL_ID_TAKEN',
    ),
  },
});

const txParams = z.object({ restaurantId: z.uuid() });

registry.registerPath({
  ...route('terminalTx.list'),
  summary: 'Terminal transactions (the matching queue)',
  description: `Newest first, ${TERMINAL_TX_PAGE_SIZE} per page. \`matched=false\` is the manual queue. Matched automatically: the vendor reference is the order number or the receipt reference staff typed (exact), or exactly one order with a terminal payment of the same amount recorded within ±${MATCH_WINDOW_MINUTES} minutes (heuristic). Matching never changes amounts.`,
  request: { params: txParams, query: tv.terminalTxQuery },
  responses: {
    200: {
      description: 'Transactions',
      ...json(z.object({ items: z.array(TerminalTxSchema), nextCursor: z.string().nullable() })),
    },
    ...tenantErrors,
  },
});

registry.registerPath({
  ...route('terminalTx.match'),
  summary: 'Match a transaction to an order',
  description:
    'Send the order (`orderId`) or its payment (`paymentId`). The order must have a terminal payment recorded by staff with at least this amount not yet confirmed; one order can have several transactions (split payment). Audited.',
  request: { params: tv.terminalTxParams, body: json(tv.matchBody) },
  responses: {
    200: { description: 'Matched', ...json(TerminalTxSchema) },
    400: problemResponse('VALIDATION_FAILED'),
    ...tenantErrors,
    ...notFound,
    409: problemResponse(
      'TERMINAL_TX_MATCHED, TERMINAL_TX_NOT_MATCHABLE, PAYMENT_NOT_TERMINAL, MATCH_EXCEEDS_TERMINAL_AMOUNT',
    ),
  },
});

registry.registerPath({
  ...route('terminalTx.unmatch'),
  summary: 'Undo a match',
  description:
    'For a wrong automatic or manual match. The transaction goes back to the queue and is not matched automatically again. Audited.',
  request: { params: tv.terminalTxParams },
  responses: {
    200: { description: 'Unmatched', ...json(TerminalTxSchema) },
    ...tenantErrors,
    ...notFound,
    409: problemResponse('TERMINAL_TX_NOT_MATCHED'),
  },
});

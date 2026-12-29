import { z } from 'zod';
import {
  PAYMENT_ACCOUNT_STATUSES,
  PAYMENT_EVENT_TYPES,
  PAYMENT_SANDBOX_SIGNATURE_HEADER,
} from '../../integrations/payments/payment-provider.js';
import { PAYMENT_METHODS, PAYMENT_STATUSES, ORDER_STATUSES } from '../../models/orders.js';
import { checkoutParams } from '../../validators/checkout.validators.js';
import * as opv from '../../validators/online-payment.validators.js';
import { orderParams } from '../../validators/order.validators.js';
import { problemResponse, registry } from '../registry.js';
import { PaymentSessionSchema } from './checkout.docs.js';
import { json, route, tenantErrors } from './merchant.docs.js';
import { RefundSchema } from './payment.docs.js';

// ---------- Online payments (F25) ----------

const PaymentAccountSchema = registry.register(
  'PaymentAccount',
  z.object({
    provider: z.string(),
    accountId: z.string().openapi({ description: "The restaurant's account at the provider" }),
    status: z.enum(PAYMENT_ACCOUNT_STATUSES),
    chargesEnabled: z
      .boolean()
      .openapi({ description: 'The provider lets it take payments (KYC done)' }),
    payoutsEnabled: z.boolean(),
    updatedAt: z.iso.datetime(),
  }),
);

const restaurantParams = z.object({ restaurantId: z.uuid() });

registry.registerPath({
  ...route('paymentAccount.get'),
  summary: 'The online payment account of a restaurant (owner)',
  description:
    'Customers can pay online when the platform switch (`payments.online_enabled`) is on, a payment provider is configured, and this account has charges enabled. `account` is null until onboarding starts.',
  request: { params: restaurantParams },
  responses: {
    200: {
      description: 'The account state',
      ...json(
        z.object({
          provider: z.string().nullable(),
          account: PaymentAccountSchema.nullable(),
          live: z.boolean(),
          platformEnabled: z.boolean(),
          available: z.boolean(),
        }),
      ),
    },
    ...tenantErrors,
  },
});

registry.registerPath({
  ...route('paymentAccount.onboardingLink'),
  summary: 'Start or continue onboarding at the payment provider (owner)',
  description:
    "Creates the restaurant's connected account on first use and returns the provider's hosted onboarding page (identity and bank checks are the provider's). The restaurant is the merchant of record: its customers' money settles to its own account, with no platform fee. The account's state then arrives by webhook. Audited.",
  request: { params: restaurantParams },
  responses: {
    201: {
      description: 'Onboarding link',
      ...json(
        z.object({ url: z.string(), expiresAt: z.iso.datetime(), account: PaymentAccountSchema }),
      ),
    },
    ...tenantErrors,
    409: problemResponse('ONLINE_PAYMENT_UNAVAILABLE (no payment provider configured)'),
    502: problemResponse('PAYMENT_PROVIDER_ERROR'),
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/v1/checkouts/{checkoutId}/payment-status',
  tags: ['Checkout'],
  summary: 'Payment status of a checkout (after the redirect back from the provider)',
  description:
    "The redirect itself proves nothing: only the provider's signed webhook marks a payment paid. Poll this until `status` leaves `awaiting_payment`. While waiting, a closed or missing payment page is reopened when time is left (`session.url`). Visible to the checkout's customer, or the guest whose verified phone placed it.",
  request: { params: checkoutParams },
  responses: {
    200: {
      description: 'Status',
      ...json(
        z.object({
          checkoutId: z.uuid(),
          status: z.enum(['not_required', 'awaiting_payment', 'paid', 'partially_paid', 'failed']),
          session: PaymentSessionSchema.nullable(),
          orders: z.array(
            z.object({
              orderId: z.uuid(),
              orderNumber: z.string(),
              restaurantName: z.string(),
              orderStatus: z.enum(ORDER_STATUSES),
              paymentMethod: z.enum(PAYMENT_METHODS),
              paymentStatus: z.enum(PAYMENT_STATUSES),
              amountOre: z.number().int(),
            }),
          ),
        }),
      ),
    },
    401: problemResponse('UNAUTHORIZED'),
    404: problemResponse('NOT_FOUND'),
  },
});

registry.registerPath({
  method: 'post',
  path: '/api/v1/webhooks/payments/{provider}',
  tags: ['Webhooks'],
  summary: 'Payment provider webhook',
  description: `Events pushed by the payment provider, checked byte for byte against the signature by its adapter (invalid → 400, unknown provider → 404). Each event id is stored once: a replay answers 200 with \`duplicate: true\` and changes nothing. A paid charge releases its order to the restaurant (\`order.placed\`); a failed or expired one closes it as \`payment_expired\`; money that arrives after that is refunded at once. Refunds made in the provider's dashboard are recorded; chargebacks flag the payment for review.

Until the provider is chosen (D11), development uses the sandbox adapter (provider \`default\`, \`PAYMENTS_SANDBOX_WEBHOOK_SECRET\`): header \`${PAYMENT_SANDBOX_SIGNATURE_HEADER}: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">\`, at most 5 minutes old.`,
  request: {
    params: opv.paymentWebhookParams,
    body: {
      description:
        'The sandbox format; real providers send their own (their adapter reads it). `data` by type: account.updated {accountId, status, chargesEnabled, payoutsEnabled}; session.completed / session.expired {sessionId}; payment.succeeded {paymentId, amountOre}; payment.failed {paymentId, reason?}; refund.succeeded {paymentId, refundId, amountOre}; chargeback.created {paymentId, amountOre, reason?}. `paymentId` is the provider’s charge id.',
      ...json(
        z.object({
          id: z.string().openapi({ description: 'The event id (unique per provider)' }),
          type: z.enum(PAYMENT_EVENT_TYPES),
          occurredAt: z.iso.datetime(),
          data: z.record(z.string(), z.unknown()),
        }),
      ),
    },
  },
  responses: {
    200: {
      description: 'Received',
      ...json(
        z.object({
          eventId: z.string(),
          type: z.enum(PAYMENT_EVENT_TYPES),
          duplicate: z.boolean(),
          result: z.record(z.string(), z.unknown()),
        }),
      ),
    },
    400: problemResponse('WEBHOOK_INVALID'),
    404: problemResponse('NOT_FOUND'),
    429: problemResponse('RATE_LIMITED'),
  },
});

registry.registerPath({
  method: 'post',
  path: '/api/v1/admin/orders/{orderId}/refunds',
  tags: ['Admin'],
  summary: 'Refund an online-paid order through the payment provider (support, audited)',
  description:
    "Any restaurant's online order, never more than paid minus refunded, with a reason of at least 10 characters. Cash and terminal orders are refunded by the restaurant itself.",
  request: { params: orderParams, body: json(opv.adminRefundBody) },
  responses: {
    201: { description: 'Refunded', ...json(z.object({ refund: RefundSchema })) },
    400: problemResponse('VALIDATION_FAILED'),
    401: problemResponse('UNAUTHORIZED'),
    403: problemResponse('FORBIDDEN'),
    404: problemResponse('NOT_FOUND'),
    409: problemResponse('PAYMENT_NOT_ONLINE, PAYMENT_STATE_CONFLICT, REFUND_EXCEEDS_PAID'),
    502: problemResponse('PAYMENT_PROVIDER_ERROR'),
  },
});

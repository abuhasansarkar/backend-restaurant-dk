import { ComboLineSchema } from './combo.docs.js';
import { z } from 'zod';
import {
  checkoutParams,
  checkoutQuoteBody,
  myOrdersQuery,
  placeCheckoutBody,
} from '../../validators/checkout.validators.js';
import { PAYMENT_METHODS } from '../../models/orders.js';
import { ONLINE_METHODS } from '../../integrations/payments/payment-provider.js';
import { PAYMENT_SESSION_STATUSES } from '../../models/online-payments.js';
import { problemResponse, registry } from '../registry.js';
import { LineOfferSchema } from './cart.docs.js';
import { json } from './merchant.docs.js';

// ---------- Schemas (F13) ----------

export const PaymentSessionSchema = registry.register(
  'PaymentSession',
  z.object({
    provider: z.string(),
    sessionId: z.string().openapi({ description: "The provider's session id" }),
    method: z.enum(ONLINE_METHODS),
    status: z.enum(PAYMENT_SESSION_STATUSES),
    url: z
      .string()
      .nullable()
      .openapi({ description: "The provider's hosted payment page; null once closed" }),
    expiresAt: z.iso.datetime(),
  }),
);

const VatLineSchema = z.object({
  rateBp: z.number().int().openapi({ description: '2500 = 25 %' }),
  grossOre: z.number().int(),
  vatOre: z
    .number()
    .int()
    .openapi({ description: 'VAT included in grossOre (rounded half-up per line)' }),
});

const name = { nameDa: z.string(), nameEn: z.string().nullable() };
const option = z.object({ id: z.uuid(), ...name, priceDeltaOre: z.number().int() });

const QuoteIssueSchema = z.object({
  code: z.string().openapi({
    description: 'A cart issue code (see CartIssue) or NOT_IN_CART',
  }),
  blocking: z.boolean(),
  lineId: z.uuid().optional(),
  reason: z.string().optional(),
  missingOre: z.number().int().optional(),
  nextOpenAt: z.iso.datetime().nullable().optional(),
});

const QuoteSchema = registry.register(
  'CheckoutQuote',
  z.object({
    groups: z.array(
      z.object({
        restaurant: z.object({
          id: z.uuid(),
          slug: z.string().nullable(),
          name: z.string().nullable(),
        }),
        fulfilment: z.enum(['delivery', 'pickup']).nullable(),
        scheduledFor: z.iso.datetime().nullable(),
        lines: z.array(
          z.object({
            lineId: z.uuid(),
            itemId: z.uuid(),
            comboId: z.uuid().nullable(),
            nameDa: z.string().nullable(),
            nameEn: z.string().nullable(),
            variant: z.object({ id: z.uuid(), ...name }).nullable(),
            options: z.array(option),
            combo: ComboLineSchema.nullable(),
            qty: z.number().int(),
            note: z.string().nullable(),
            available: z.boolean(),
            minAge: z.number().int().nullable(),
            unitPriceOre: z.number().int().nullable(),
            lineTotalOre: z.number().int(),
            offer: LineOfferSchema.nullable(),
          }),
        ),
        itemsSubtotalOre: z.number().int(),
        deliveryFeeOre: z.number().int(),
        serviceFeeOre: z.number().int().openapi({ description: 'Always 0 (D4)' }),
        discountOre: z.number().int().openapi({
          description: 'F27: the coupon’s discount on the food subtotal (never the delivery fee)',
        }),
        totalOre: z.number().int().openapi({ description: 'After the discount' }),
        vatBreakdown: z.array(VatLineSchema).openapi({
          description:
            'After the discount, which is split across the food VAT rates in proportion (largest remainder)',
        }),
        coupon: z
          .object({
            code: z.string(),
            discountOre: z.number().int(),
            offersExcluded: z.boolean().openapi({
              description: 'F42: items on offer in this group did not count for the coupon',
            }),
          })
          .nullable()
          .openapi({ description: 'F27: the `couponCode` that applies to this group' }),
        couponError: z
          .object({
            code: z.string().openapi({
              example: 'COUPON_MIN_ORDER_NOT_MET',
              description:
                'COUPON_NOT_FOUND, COUPON_INACTIVE, COUPON_EXPIRED, COUPON_NOT_STARTED, COUPON_MIN_ORDER_NOT_MET, COUPON_USAGE_LIMIT_REACHED, COUPON_CUSTOMER_LIMIT_REACHED, COUPON_NOT_ELIGIBLE, COUPON_FULFILMENT_NOT_ALLOWED, COUPON_NOT_FOR_OFFERS (F42: too little that is not on offer)',
            }),
            message: z.string(),
            minSubtotalOre: z.number().int().optional(),
          })
          .nullable()
          .openapi({
            description:
              'F27: why the code does not apply (the group is not orderable with it). Remove the code or fix the order. Per-customer and first-order rules are checked only once the phone is known.',
          }),
        minAge: z.number().int().nullable().openapi({
          description:
            'F37: 16 or 18 when the group holds an age-restricted item; placing then needs `ageConfirmed: true`',
        }),
        minOrderOre: z.number().int().nullable(),
        etaMin: z.number().int().nullable(),
        etaMax: z.number().int().nullable(),
        paymentMethods: z.array(z.enum(PAYMENT_METHODS)).openapi({
          description:
            'Cash on delivery or at pickup; plus `online_card` and `online_mobilepay` where the restaurant takes online payments (F25)',
        }),
        issues: z.array(QuoteIssueSchema),
        orderable: z.boolean(),
      }),
    ),
    totalOre: z.number().int(),
    orderable: z.boolean(),
  }),
);

/** F34: what the restaurant removed, lowered or replaced. */
export const OrderChangeSchema = registry.register(
  'OrderChange',
  z.object({
    id: z.uuid(),
    at: z.iso.datetime(),
    lines: z.array(
      z.object({
        kind: z.enum(['removed', 'reduced', 'replaced']),
        ...name,
        qtyBefore: z.number().int(),
        qtyAfter: z.number().int(),
        savedOre: z.number().int(),
        replacement: z.object(name).nullable(),
      }),
    ),
    amountOre: z.number().int().openapi({
      description:
        'What the customer saves. Cash orders: the totals are already lower. Paid online: the totals stay as paid and `refundOre` goes back to the card.',
    }),
    refundOre: z.number().int(),
    refundedAt: z.iso.datetime().nullable(),
  }),
);

const OrderSchema = z.object({
  id: z.uuid(),
  orderNumber: z.string().openapi({ example: 'DP-1001' }),
  restaurant: z.object({
    id: z.uuid(),
    slug: z.string().nullable(),
    name: z.string(),
    phone: z.string().nullable(),
    address: z.object({
      street: z.string().nullable(),
      postcode: z.string().nullable(),
      city: z.string().nullable(),
    }),
    cvr: z.string(),
  }),
  status: z.string().openapi({ description: 'placed on creation (F14 moves it on)' }),
  fulfilment: z.enum(['delivery', 'pickup']),
  scheduledFor: z.iso.datetime().nullable(),
  address: z
    .object({
      darId: z.string(),
      street: z.string(),
      houseNo: z.string(),
      floor: z.string().nullable(),
      door: z.string().nullable(),
      postcode: z.string(),
      city: z.string(),
      instructions: z.string().nullable(),
      location: z.object({ lat: z.number(), lng: z.number() }).nullable(),
    })
    .nullable(),
  note: z.string().nullable(),
  items: z.array(
    z.object({
      id: z.uuid(),
      itemId: z.uuid().nullable().openapi({ description: 'null on combo lines (F28)' }),
      comboId: z.uuid().nullable(),
      combo: ComboLineSchema.nullable().openapi({
        description: 'F28: the combo as ordered; later menu edits never change it',
      }),
      ...name,
      variant: z.object({ id: z.uuid(), ...name }).nullable(),
      options: z.array(option),
      qty: z.number().int(),
      unitPriceOre: z.number().int(),
      lineTotalOre: z.number().int(),
      offer: LineOfferSchema.omit({ endsAt: true })
        .nullable()
        .openapi({ description: 'F42: the offer it was bought on, as it was then' }),
      vatRateBp: z.number().int(),
      note: z.string().nullable(),
      allergens: z.array(
        z.object({ code: z.string(), level: z.enum(['contains', 'may_contain']) }),
      ),
      minAge: z.number().int().nullable(),
      forName: z.string().nullable().openapi({ description: 'F39: whose food in a group order' }),
    }),
  ),
  minAge: z
    .number()
    .int()
    .nullable()
    .openapi({ description: 'F37: ID is checked at hand-over when set' }),
  deliveryPin: z.string().nullable().optional().openapi({
    description:
      'F33: 4 digits to tell the driver at the door. Only in the customer’s own view of a delivery order; the restaurant and the driver never see it.',
  }),
  unreadMessages: z
    .number()
    .int()
    .optional()
    .openapi({ description: 'F38: messages from the restaurant not read yet' }),
  changes: z.array(OrderChangeSchema).openapi({ description: 'F34, oldest first' }),
  itemsSubtotalOre: z.number().int(),
  deliveryFeeOre: z.number().int(),
  serviceFeeOre: z.number().int(),
  discountOre: z.number().int(),
  coupon: z
    .object({ code: z.string() })
    .nullable()
    .openapi({ description: 'F27: the coupon used, as it was when ordered' }),
  totalOre: z.number().int(),
  vatBreakdown: z.array(VatLineSchema),
  etaMin: z.number().int().nullable(),
  etaMax: z.number().int().nullable(),
  payment: z
    .object({
      method: z.enum(['pay_on_delivery', 'pay_at_pickup', 'online_card', 'online_mobilepay']),
      status: z.string(),
      amountDueOre: z.number().int(),
      amountPaidOre: z.number().int(),
    })
    .nullable(),
  createdAt: z.iso.datetime(),
});

const CheckoutSchema = registry.register(
  'Checkout',
  z.object({
    id: z.uuid(),
    createdAt: z.iso.datetime(),
    contact: z.object({ name: z.string(), phone: z.string() }),
    totalOre: z.number().int(),
    orders: z.array(OrderSchema),
  }),
);

// ---------- Paths ----------

const who =
  'Signed-in customers use their cart; guests need the `rdk_guest` cookie (phone verified by SMS code) and the `rdk_cart` cookie.';

registry.registerPath({
  method: 'post',
  path: '/api/v1/checkouts/quote',
  tags: ['Checkout'],
  summary: 'Totals, VAT and issues for the chosen cart groups (no writes)',
  description: `Exactly what placing would charge: prices come from the live menu, the delivery fee from the matched zone. ${who}`,
  request: { body: json(checkoutQuoteBody) },
  responses: {
    200: { description: 'Quote', ...json(QuoteSchema) },
    401: problemResponse('UNAUTHORIZED (a saved address needs a sign-in)'),
    404: problemResponse('NOT_FOUND (address)'),
    422: problemResponse('CART_EMPTY'),
  },
});

registry.registerPath({
  method: 'post',
  path: '/api/v1/checkouts',
  tags: ['Checkout'],
  summary: 'Place the checkout: one order per restaurant, all or nothing',
  description: `${who} Requires an \`Idempotency-Key\` header: a repeat with the same key and body returns the stored 201 (header \`Idempotent-Replayed: true\`). Every group is re-priced in one transaction; any blocking issue → 422 and nothing is placed. The purchased groups leave the cart. Limits (D10, cash orders only): 2 unfinished unpaid checkouts per customer/phone; first-time customers at most 1,000 kr per order. Rate limit: 10 per 10 minutes.

**Online payment (F25)**: \`online_card\` / \`online_mobilepay\` (one online method per checkout) where the platform switch is on and the restaurant's payment account has charges enabled (see the quote's \`paymentMethods\`), else 409 ONLINE_PAYMENT_UNAVAILABLE. Online orders are \`awaiting_payment\` and invisible to the restaurant until the payment provider confirms the payment; the response's \`paymentSession.url\` is the provider's hosted page (card data never reaches us). Unpaid after 30 minutes → \`payment_expired\`. After the redirect back, poll \`GET /checkouts/{checkoutId}/payment-status\`.`,
  request: {
    headers: z.object({
      'idempotency-key': z.string().min(8).max(100).openapi({ example: '7f9c2b6e-checkout-1' }),
    }),
    body: json(placeCheckoutBody),
  },
  responses: {
    201: {
      description: 'Placed',
      ...json(
        CheckoutSchema.extend({
          paymentSession: PaymentSessionSchema.nullable().optional().openapi({
            description:
              'Only with online orders: where to pay. null when the provider could not be reached (payment-status opens it later).',
          }),
        }),
      ),
    },
    400: problemResponse('VALIDATION_FAILED, IDEMPOTENCY_KEY_REQUIRED, CONTACT_REQUIRED'),
    403: problemResponse('PHONE_NOT_VERIFIED, CUSTOMER_BLOCKED'),
    404: problemResponse('COUPON_NOT_FOUND (`restaurantId`): the restaurant has no such code'),
    409: problemResponse(
      'PRICE_CHANGED (groups[] with expected and new totals), COD_LIMIT_REACHED (reason MAX_OPEN_ORDERS or FIRST_ORDER_MAX), CART_RESTAURANT_LIMIT, IDEMPOTENCY_IN_PROGRESS, ONLINE_PAYMENT_UNAVAILABLE (`restaurantId`)',
    ),
    422: problemResponse(
      'CHECKOUT_INVALID (groups[] with restaurantId and issues[]), CART_EMPTY, IDEMPOTENCY_KEY_REUSED; AGE_CONFIRMATION_REQUIRED (`minAge`; F37: send `ageConfirmed: true`), F27 coupon codes with `restaurantId`: COUPON_INACTIVE, COUPON_EXPIRED, COUPON_NOT_STARTED, COUPON_MIN_ORDER_NOT_MET (`minSubtotalOre`), COUPON_USAGE_LIMIT_REACHED, COUPON_CUSTOMER_LIMIT_REACHED, COUPON_NOT_ELIGIBLE, COUPON_FULFILMENT_NOT_ALLOWED, COUPON_NOT_FOR_OFFERS (F42: too little that is not on offer). A refused coupon places nothing.',
    ),
    429: problemResponse('RATE_LIMITED'),
    503: problemResponse(
      'SERVICE_UNAVAILABLE (retry with the same key), MAINTENANCE (ordering paused by the platform; `Retry-After` header, see GET /status)',
    ),
  },
});

const platformStatus = z.object({
  minBuild: z.number().int().openapi({ description: 'Older builds must update; 0 = no limit' }),
  latestBuild: z.number().int().openapi({ description: 'Older builds may be told; 0 = unknown' }),
  storeUrl: z.url().nullable(),
});
const StatusSchema = registry.register(
  'PlatformStatus',
  z.object({
    maintenance: z.boolean(),
    ageRestrictedOrdering: z
      .boolean()
      .openapi({ description: 'F37: false = 16+/18+ items are shown but cannot be ordered' }),
    app: z
      .object({ android: platformStatus, ios: platformStatus })
      .openapi({ description: 'F35: app build limits' }),
  }),
);

registry.registerPath({
  method: 'get',
  path: '/api/v1/status',
  tags: ['Public'],
  summary: 'Platform status for the customer apps (maintenance mode)',
  description:
    'While `maintenance` is true new checkouts answer 503 MAINTENANCE; browsing, carts, tracking, merchants and admin keep working. Cached 15 s.',
  responses: {
    200: { description: 'Status', ...json(StatusSchema) },
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/v1/checkouts/{checkoutId}',
  tags: ['Checkout'],
  summary: 'A placed checkout with its orders (receipt data)',
  description:
    'Visible to its customer, or to the guest whose verified phone placed it (`rdk_guest` cookie).',
  request: { params: checkoutParams },
  responses: {
    200: { description: 'Checkout', ...json(CheckoutSchema) },
    401: problemResponse('UNAUTHORIZED'),
    404: problemResponse('NOT_FOUND'),
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/v1/me/orders',
  tags: ['Checkout'],
  summary: 'My order history, grouped by checkout (newest first)',
  request: { query: myOrdersQuery },
  responses: {
    200: {
      description: 'A page of checkouts',
      ...json(z.object({ items: z.array(CheckoutSchema), nextCursor: z.string().nullable() })),
    },
    401: problemResponse('UNAUTHORIZED'),
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/v1/checkouts/recover',
  tags: ['Checkout'],
  summary: 'Recover a committed checkout for the current user or verified guest',
  request: { headers: z.object({ 'idempotency-key': z.string() }) },
  responses: {
    200: {
      description: 'Committed checkout id or null',
      ...json(z.object({ checkoutId: z.uuid().nullable() })),
    },
    400: problemResponse('Invalid key'),
    403: problemResponse('Verify phone first'),
  },
});

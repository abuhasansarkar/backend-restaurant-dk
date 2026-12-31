import { ComboLineSchema } from './combo.docs.js';
import { z } from 'zod';
import {
  addCartItemBody,
  cartAddressBody,
  cartLineParams,
  cartPrefsBody,
  cartRestaurantParams,
  slotsQuery,
  updateCartItemBody,
} from '../../validators/cart.validators.js';
import { problemResponse, registry } from '../registry.js';
import { json } from './merchant.docs.js';
import { ImageSchema } from './restaurant.docs.js';

// ---------- Schemas (F12) ----------

const ISSUE_CODES = [
  'RESTAURANT_UNAVAILABLE',
  'RESTAURANT_CLOSED',
  'RESTAURANT_PAUSED',
  'DELIVERY_UNAVAILABLE',
  'PICKUP_UNAVAILABLE',
  'ADDRESS_REQUIRED',
  'OUTSIDE_DELIVERY_ZONE',
  'BELOW_MIN_ORDER',
  'SLOT_UNAVAILABLE',
  'ITEM_UNAVAILABLE',
  'MODIFIER_INVALID',
  'PRICE_CHANGED',
] as const;

const IssueSchema = registry.register(
  'CartIssue',
  z.object({
    code: z.enum(ISSUE_CODES),
    blocking: z.boolean().openapi({ description: 'false only for PRICE_CHANGED (a notice)' }),
    lineId: z.uuid().optional(),
    reason: z.string().optional().openapi({
      description:
        'ITEM_UNAVAILABLE: REMOVED, UNAVAILABLE, SOLD_OUT, OUTSIDE_HOURS, NOT_FOR_DELIVERY, NOT_FOR_PICKUP, VARIANT_REMOVED, AGE_RESTRICTED (F37: the platform does not sell 16+/18+ items online). MODIFIER_INVALID: OPTION_REMOVED, OPTION_NOT_ALLOWED, OPTION_UNAVAILABLE, GROUP_MIN, GROUP_MAX. PRICE_CHANGED: OFFER_ENDED (F42) when the price seen was an offer’s.',
    }),
    groupId: z.uuid().optional(),
    missingOre: z.number().int().optional(),
    nextOpenAt: z.iso.datetime().nullable().optional(),
    previousUnitPriceOre: z.number().int().optional(),
    unitPriceOre: z.number().int().optional(),
    offer: z
      .object({ nameDa: z.string(), nameEn: z.string().nullable() })
      .optional()
      .openapi({ description: 'F42: PRICE_CHANGED with reason OFFER_ENDED: the offer that ended' }),
  }),
);

export const LineOfferSchema = registry.register(
  'LineOffer',
  z.object({
    nameDa: z.string(),
    nameEn: z.string().nullable(),
    beforeUnitPriceOre: z.number().int().nullable().openapi({
      description:
        '⚖️ The price that may be struck through (extras included): the lowest of the 30 days before the offer. Null: show no before price and no saving.',
    }),
    endsAt: z.iso.datetime().nullable().openapi({ description: 'When the offer price ends' }),
  }),
);

const name = { nameDa: z.string(), nameEn: z.string().nullable() };
const LineSchema = z.object({
  id: z.uuid(),
  itemId: z.uuid().nullable().openapi({ description: 'null on combo lines (F28)' }),
  comboId: z.uuid().nullable().openapi({ description: 'F28: set on combo lines' }),
  nameDa: z.string().nullable(),
  nameEn: z.string().nullable(),
  image: ImageSchema.openapi({
    description: 'The photo of the dish or combo; null without one',
  }),
  variant: z.object({ id: z.uuid(), ...name }).nullable(),
  options: z.array(z.object({ id: z.uuid(), ...name, priceDeltaOre: z.number().int() })),
  optionIds: z.array(z.uuid()),
  combo: ComboLineSchema.nullable(),
  qty: z.number().int(),
  note: z.string().nullable(),
  forName: z
    .string()
    .nullable()
    .openapi({ description: 'F39: the person in a group order; null = the cart’s owner' }),
  available: z.boolean(),
  minAge: z.number().int().nullable().openapi({ description: 'F37: 16, 18 or null' }),
  unitPriceOre: z.number().int().nullable(),
  lineTotalOre: z.number().int(),
  offer: LineOfferSchema.nullable().openapi({
    description: 'F42: the offer behind the price; null = the normal price',
  }),
});

const GroupSchema = z.object({
  restaurant: z.object({
    id: z.uuid(),
    slug: z.string().nullable(),
    name: z.string().nullable(),
    logo: ImageSchema,
  }),
  fulfilment: z.enum(['delivery', 'pickup']),
  scheduledFor: z.iso.datetime().nullable(),
  note: z.string().nullable(),
  lines: z.array(LineSchema),
  subtotalOre: z.number().int().openapi({ description: 'Available lines only' }),
  deliveryFeeOre: z.number().int(),
  totalOre: z.number().int(),
  minOrderOre: z.number().int().nullable(),
  etaMin: z.number().int().nullable(),
  etaMax: z.number().int().nullable(),
  issues: z.array(IssueSchema),
  orderable: z.boolean(),
});

export const CartSchema = registry.register(
  'Cart',
  z.object({
    address: z
      .object({
        darId: z.string(),
        street: z.string(),
        houseNo: z.string(),
        floor: z.string().nullable(),
        door: z.string().nullable(),
        postcode: z.string(),
        city: z.string(),
        location: z.object({ lat: z.number(), lng: z.number() }),
        savedAddressId: z.uuid().nullable(),
      })
      .nullable(),
    groups: z.array(GroupSchema),
    groupOrders: z
      .array(
        z.object({
          restaurantId: z.uuid(),
          token: z.string().openapi({ description: 'In the link others join with' }),
          hostName: z.string(),
          status: z.enum(['open', 'locked']),
          participants: z.array(z.object({ id: z.uuid(), name: z.string() })),
        }),
      )
      .openapi({ description: 'F39: running group orders of this cart' }),
    subtotalOre: z.number().int(),
    deliveryFeeOre: z.number().int(),
    totalOre: z.number().int(),
    orderable: z.boolean(),
    expiresAt: z.iso.datetime().nullable(),
  }),
);

// ---------- Paths ----------

const ok = (description: string, status = 200) => ({
  [status]: { description, ...json(CartSchema) },
});
const notFound = { 404: problemResponse('NOT_FOUND, NOT_IN_CART') };
const owner =
  'The cart of the signed-in user, or of the guest holding the `rdk_cart` cookie (set on the first change; httpOnly; the server stores only a hash). Never addressed by id.';

const path = (
  method: 'get' | 'post' | 'patch' | 'put' | 'delete',
  p: string,
  summary: string,
  request: Record<string, unknown>,
  responses: Record<number, unknown>,
  description = owner,
) =>
  registry.registerPath({
    method,
    path: `/api/v1/cart${p}`,
    tags: ['Cart'],
    summary,
    description,
    request,
    responses,
  } as Parameters<typeof registry.registerPath>[0]);

path(
  'get',
  '',
  'My cart: groups per restaurant with live prices, totals and issues',
  {},
  ok('Cart (empty when there is none)'),
  `${owner} Prices come from the live menu on every read; a PRICE_CHANGED notice is shown once.`,
);
path(
  'post',
  '/items',
  'Add an item, or a combo with its picked parts (identical configurations are merged)',
  { body: json(addCartItemBody) },
  {
    ...ok('Cart', 201),
    400: problemResponse('VALIDATION_FAILED, MODIFIER_RULE_VIOLATION, COMBO_CHOICE_INVALID'),
    404: problemResponse('ITEM_NOT_FOUND, COMBO_NOT_FOUND'),
    409: problemResponse(
      'ITEM_UNAVAILABLE, CART_RESTAURANT_LIMIT, CART_LINE_LIMIT, CART_QTY_LIMIT',
    ),
  },
  `${owner} At most 3 restaurants (configurable), 50 lines, 99 per line.`,
);
path(
  'patch',
  '/items/{lineId}',
  'Change quantity or note of a line',
  { params: cartLineParams, body: json(updateCartItemBody) },
  { ...ok('Cart'), ...notFound, 409: problemResponse('CART_QTY_LIMIT') },
);
path(
  'delete',
  '/items/{lineId}',
  'Remove a line',
  { params: cartLineParams },
  {
    ...ok('Cart'),
    ...notFound,
  },
);
path(
  'delete',
  '/restaurants/{restaurantId}',
  'Remove everything from one restaurant',
  { params: cartRestaurantParams },
  { ...ok('Cart'), ...notFound },
);
path(
  'put',
  '/restaurants/{restaurantId}/prefs',
  'Delivery or pickup, ASAP or a 15-minute slot, a note for the restaurant',
  { params: cartRestaurantParams, body: json(cartPrefsBody) },
  {
    ...ok('Cart'),
    ...notFound,
    409: problemResponse('DELIVERY_UNAVAILABLE, PICKUP_UNAVAILABLE, SLOT_UNAVAILABLE'),
  },
);
registry.registerPath({
  method: 'get',
  path: '/api/v1/cart/restaurants/{restaurantId}/slots',
  tags: ['Cart'],
  summary: 'Bookable slots for a scheduled order (next 7 days)',
  description:
    'Inside the opening hours of the service, at least the ETA after opening and after now (delivery uses the cart address), every 15 minutes.',
  request: { params: cartRestaurantParams, query: slotsQuery },
  responses: {
    200: { description: 'Slots', ...json(z.object({ items: z.array(z.iso.datetime()) })) },
    ...notFound,
  },
});
path(
  'put',
  '/address',
  'Delivery address: a saved address (signed in) or a provider address',
  { body: json(cartAddressBody) },
  {
    ...ok('Cart'),
    401: problemResponse('UNAUTHORIZED (saved addresses need a sign-in)'),
    404: problemResponse('ADDRESS_NOT_FOUND, NOT_FOUND'),
    503: problemResponse('ADDRESS_PROVIDER_UNAVAILABLE'),
  },
);
path(
  'delete',
  '/address',
  'Forget the delivery address (the customer now looks at a whole postcode)',
  {},
  ok('Cart'),
);
registry.registerPath({
  method: 'post',
  path: '/api/v1/cart/merge',
  tags: ['Cart'],
  summary: 'After sign-in: move the guest cart into my cart',
  description:
    'Reads the `rdk_cart` cookie, adds its lines to the signed-in user’s cart (limits apply; lines that do not fit are listed in `merge.skipped`), deletes the guest cart and clears the cookie.',
  responses: {
    200: {
      description: 'Merged cart',
      ...json(
        CartSchema.extend({
          merge: z.object({
            moved: z.number().int(),
            skipped: z.array(
              z.object({ itemId: z.uuid(), qty: z.number().int(), code: z.string() }),
            ),
          }),
        }),
      ),
    },
    401: problemResponse('UNAUTHORIZED'),
  },
});

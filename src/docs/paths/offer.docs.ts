import { z } from 'zod';
import { OFFER_KINDS, OFFER_MAX_DAYS, OFFER_MAX_WINDOWS } from '../../config/offers.js';
import type { MerchantRouteId } from '../../routes/merchant/merchant-route-table.js';
import * as ov from '../../validators/offer.validators.js';
import { problemResponse, registry } from '../registry.js';
import { json, restaurantParams, route, tenantErrors } from './merchant.docs.js';

// ---------- Schemas (F42) ----------

const line = {
  itemId: z.uuid(),
  variantId: z.uuid().nullable(),
  nameDa: z.string(),
  nameEn: z.string().nullable(),
  variantNameDa: z.string().nullable(),
  variantNameEn: z.string().nullable(),
  normalPriceOre: z.number().int(),
  offerPriceOre: z.number().int().nullable().openapi({
    description: 'Null: the offer does not lower this price (any more), so it does not apply',
  }),
};
const period = z.object({ startsAt: z.iso.datetime(), endsAt: z.iso.datetime() });

const OfferSchema = registry.register(
  'Offer',
  z.object({
    id: z.uuid(),
    nameDa: z.string(),
    nameEn: z.string().nullable(),
    kind: z.enum(OFFER_KINDS),
    percent: z.number().int().nullable(),
    amountOre: z.number().int().nullable(),
    startsOn: z.iso.date(),
    endsOn: z.iso.date().openapi({ description: 'Included' }),
    weekdays: z
      .array(z.number().int())
      .nullable()
      .openapi({ description: 'ISO weekdays (1 = Monday); null = every day' }),
    windows: z.array(z.object({ from: z.string(), until: z.string() })).openapi({
      description:
        'Daily hours, Copenhagen time; empty = all day. The end is exclusive. 22:00–02:00 belongs to the day it begins.',
    }),
    combineWithCoupons: z.boolean(),
    items: z.array(
      z.object({
        itemId: z.uuid(),
        variantId: z.uuid().nullable(),
        priceOre: z.number().int().nullable(),
      }),
    ),
    lines: z.array(z.object(line)),
    status: z.enum(['running', 'today', 'scheduled', 'paused', 'ended']),
    begun: z.boolean().openapi({
      description:
        'It has run: only its name, last day, hours, weekdays and coupon switch can change',
    }),
    period: period.nullable().openapi({ description: 'The hours running now, or the next ones' }),
    stats: z
      .object({
        orders: z.number().int(),
        qty: z.number().int(),
        salesOre: z.number().int(),
        discountOre: z.number().int().openapi({ description: 'Off the normal prices' }),
      })
      .openapi({ description: 'Orders with it that were not rejected, cancelled or unpaid' }),
    version: z.number().int().openapi({ description: 'Send it back with PATCH' }),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  }),
);

const PreviewSchema = registry.register(
  'OfferPreview',
  z.object({
    lines: z.array(
      z.object({
        ...line,
        beforePriceOre: z.number().int().nullable().openapi({
          description: '⚖️ The price customers would see struck through; null = none',
        }),
      }),
    ),
    first: period.nullable(),
    warnings: z.array(
      z.discriminatedUnion('code', [
        z.object({
          code: z.literal('OVERLAPS'),
          offers: z.array(
            z.object({ id: z.uuid(), nameDa: z.string(), nameEn: z.string().nullable() }),
          ),
        }),
        z.object({ code: z.literal('CLOSED'), dates: z.array(z.iso.date()), all: z.boolean() }),
        z.object({
          code: z.literal('NO_BEFORE_PRICE'),
          reason: z.enum(['HISTORY', 'NOT_LOWER']),
          itemIds: z.array(z.uuid()),
        }),
        z.object({ code: z.literal('BEFORE_PRICE_ENDS'), date: z.iso.date() }),
      ]),
    ),
  }),
);

const offerParams = restaurantParams.extend({ offerId: z.uuid() });
const about =
  'Timed offers (F42): a lower price on chosen items, on chosen days and hours, without a code. ' +
  `First and last day are required (at most ${OFFER_MAX_DAYS} days); at most ${OFFER_MAX_WINDOWS} daily windows. ` +
  'The price at the order’s time counts (scheduled orders: the scheduled time). Extras are not ' +
  'discounted; overlapping offers do not add up, the lowest price wins; combos keep their own ' +
  'price. The restaurant funds it. Changes are audited. Owners and managers.';

const doc = (
  id: MerchantRouteId,
  summary: string,
  request: Record<string, unknown>,
  responses: Record<number, unknown>,
) =>
  registry.registerPath({
    ...route(id),
    summary,
    description: about,
    request,
    responses: { ...responses, ...tenantErrors, 404: problemResponse('NOT_FOUND') },
  } as Parameters<typeof registry.registerPath>[0]);

const invalid = {
  400: problemResponse('VALIDATION_FAILED'),
  422: problemResponse('OFFER_NOT_LOWER (`items`: the prices the offer would not lower)'),
};

doc(
  'offer.list',
  'The restaurant’s offers, newest first',
  { params: restaurantParams },
  { 200: { description: 'Offers', ...json(z.object({ items: z.array(OfferSchema) })) } },
);
doc(
  'offer.create',
  'Create an offer',
  { params: restaurantParams, body: json(ov.createOfferBody) },
  {
    201: { description: 'Created', ...json(OfferSchema) },
    ...invalid,
    409: problemResponse('OFFER_LIMIT'),
  },
);
doc(
  'offer.preview',
  'What an offer would do: prices, before prices and warnings (nothing is saved)',
  { params: restaurantParams, body: json(ov.previewOfferBody) },
  {
    200: { description: 'Preview', ...json(PreviewSchema) },
    400: problemResponse('VALIDATION_FAILED'),
  },
);
doc(
  'offer.get',
  'An offer',
  { params: offerParams },
  { 200: { description: 'Offer', ...json(OfferSchema) } },
);
doc(
  'offer.update',
  'Change an offer (once it has begun: its name, last day, hours and coupon switch)',
  { params: offerParams, body: json(ov.updateOfferBody) },
  {
    200: { description: 'Updated', ...json(OfferSchema) },
    ...invalid,
    409: problemResponse('VERSION_CONFLICT, OFFER_STARTED, OFFER_ENDED'),
  },
);
doc(
  'offer.pause',
  'Pause an offer: normal prices apply at once',
  { params: offerParams },
  { 200: { description: 'Offer', ...json(OfferSchema) }, 409: problemResponse('OFFER_ENDED') },
);
doc(
  'offer.resume',
  'Resume a paused offer',
  { params: offerParams },
  { 200: { description: 'Offer', ...json(OfferSchema) }, 409: problemResponse('OFFER_ENDED') },
);
doc(
  'offer.delete',
  'Delete an offer (placed orders keep their price)',
  { params: offerParams },
  { 204: { description: 'Deleted' } },
);

import { z } from 'zod';
import {
  DELIVERY_SPEED_KMH,
  DISCOVERY_PAGE_SIZE,
  DISCOVERY_RATE_LIMIT,
  PICKUP_BROWSE_RADIUS_M,
} from '../../config/discovery.js';
import {
  DISCOVERY_MODES,
  discoveryQuery,
  searchQuery,
} from '../../validators/discovery.validators.js';
import { problemResponse, registry } from '../registry.js';
import { json } from './merchant.docs.js';
import { ImageSchema } from './restaurant.docs.js';

// ---------- Schemas (F11) ----------

const CardSchema = registry.register(
  'RestaurantCard',
  z.object({
    id: z.uuid(),
    slug: z.string(),
    name: z.string(),
    logo: ImageSchema,
    cover: ImageSchema,
    cuisines: z.array(z.object({ code: z.string(), nameDa: z.string(), nameEn: z.string() })),
    rating: z
      .object({ average: z.number(), count: z.number().int() })
      .nullable()
      .openapi({ description: 'F23: from 5 reviews in the last 12 months; null below' }),
    distanceM: z.number().int().openapi({ description: 'Straight line from the customer' }),
    location: z
      .object({ lat: z.number(), lng: z.number() })
      .nullable()
      .openapi({ description: 'The restaurant (pickup point), for the map view' }),
    status: z.object({
      open: z.boolean().openapi({ description: 'Taking orders now for the requested mode' }),
      closesAt: z.iso.datetime().nullable(),
      nextOpenAt: z.iso.datetime().nullable(),
    }),
    mode: z.enum(DISCOVERY_MODES),
    modes: z
      .object({ delivery: z.boolean(), pickup: z.boolean() })
      .openapi({ description: 'What the restaurant offers at this point' }),
    deliveryFeeOre: z.number().int().nullable().openapi({ description: 'Delivery mode only' }),
    minOrderOre: z
      .number()
      .int()
      .nullable()
      .openapi({ description: 'Delivery mode only; compared with the items subtotal' }),
    etaMin: z.number().int(),
    etaMax: z.number().int(),
    badges: z.array(z.enum(['free_delivery', 'offer'])).openapi({
      description: 'offer (F42): something on the menu is on offer right now',
    }),
  }),
);

const ListSchema = registry.register(
  'RestaurantList',
  z.object({
    items: z.array(CardSchema),
    total: z.number().int(),
    nextCursor: z.string().nullable(),
    suggestPickup: z
      .boolean()
      .openapi({ description: 'Nobody delivers here, but restaurants offer pickup nearby' }),
  }),
);

const SearchSchema = registry.register(
  'SearchResult',
  z.object({
    items: z.array(
      z.object({
        restaurant: CardSchema,
        matchedOn: z.array(z.enum(['name', 'cuisine', 'dish'])),
        dishes: z.array(
          z.object({
            id: z.uuid(),
            nameDa: z.string(),
            nameEn: z.string().nullable(),
            basePriceOre: z.number().int(),
            fromPriceOre: z.number().int().openapi({
              description:
                'Lowest variant price, or the base price without variants (no modifiers); an offer price while the offer runs (F42)',
            }),
            onOffer: z.boolean(),
            hasSizes: z.boolean().openapi({ description: '`fromPriceOre` is a “from” price' }),
          }),
        ),
      }),
    ),
    total: z.number().int(),
  }),
);

// ---------- Paths ----------

const errors = {
  400: problemResponse('VALIDATION_FAILED'),
  429: problemResponse('RATE_LIMITED'),
};

const ranking =
  'Ranking (published per the EU P2B Regulation): restaurants taking orders now come first, closed ' +
  'ones after (soonest opening first). Within each group: `recommended` = ETA, then distance; ' +
  '`distance`; `eta`; `delivery_fee` = fee, then ETA; `rating` = average rating (12 months, shown from ' +
  '5 reviews), then number of reviews, then ETA and distance; restaurants without a shown rating come last. ' +
  'Ties: name, then id. `minRating` keeps only restaurants with a shown rating of at least that value. ' +
  'No paid placement. ' +
  `Delivery ETA = current prep time + zone extra minutes + distance at ${DELIVERY_SPEED_KMH} km/h, ` +
  'rounded up to 5 minutes, shown as a 10-minute range; pickup ETA = prep time.';

registry.registerPath({
  method: 'get',
  path: '/api/v1/restaurants',
  tags: ['Public'],
  summary: 'Restaurants for an address: delivering to it, or with pickup nearby',
  description: [
    `Delivery: an active zone covers the point (F10). Pickup: within ${PICKUP_BROWSE_RADIUS_M / 1000} km.`,
    'Only live restaurants of verified merchants; a busy-paused restaurant is left out at once.',
    `${DISCOVERY_PAGE_SIZE} per page; pass \`nextCursor\` as \`cursor\`. \`q\` matches the name, a cuisine or an orderable dish.`,
    ranking,
    `Not cached (Cache-Control: private, no-store); ${DISCOVERY_RATE_LIMIT.points} requests per minute per IP; the query is not logged.`,
  ].join('\n\n'),
  request: { query: discoveryQuery },
  responses: { 200: { description: 'Restaurants', ...json(ListSchema) }, ...errors },
});

registry.registerPath({
  method: 'get',
  path: '/api/v1/search',
  tags: ['Public'],
  summary: 'Search restaurants and dishes for an address ("pizza", "butter chicken")',
  description:
    'Among restaurants available for the mode at the point: name, cuisine or dish names (da/en) ' +
    'that contain the query or are similar (trigram word similarity ≥ 0.45, so "pizzaria" finds ' +
    '"Pizzeria"). Up to 20 restaurants, open first, then by relevance; up to 3 matching dishes each.\n\n' +
    'F26: `minPriceOre`/`maxPriceOre` filter dishes by `fromPriceOre` (lowest variant or base price, no ' +
    'modifiers); with a range, a restaurant appears only with a matching dish in it. `sort=price_asc|price_desc` ' +
    'shows each restaurant’s cheapest (dearest) matching dishes and orders restaurants by that price, open ' +
    'ones first; restaurants matched without a dish come last. Ties: relevance, name, id. Default `relevance`.',
  request: { query: searchQuery },
  responses: { 200: { description: 'Results', ...json(SearchSchema) }, ...errors },
});

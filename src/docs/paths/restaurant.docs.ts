import { z } from 'zod';
import { restaurantDetailQuery } from '../../validators/discovery.validators.js';
import { HOURS_SERVICES } from '../../models/hours.js';
import { RESTAURANT_STATUSES } from '../../models/merchants.js';
import {
  openingHoursBody,
  pauseBody,
  prepTimeBody,
  specialHoursBody,
  updateRestaurantBody,
} from '../../validators/restaurant.validators.js';
import { problemResponse, registry } from '../registry.js';
import {
  json,
  PermissionSchema,
  restaurantParams,
  route,
  TenantRoleSchema,
  tenantErrors,
} from './merchant.docs.js';
import { PublicLoyaltySchema } from './loyalty.docs.js';

// ---------- Schemas (F06) ----------

const instant = z.string().nullable().openapi({ description: 'ISO 8601 UTC' });

const ServiceStatusSchema = registry.register(
  'ServiceStatus',
  z
    .object({
      open: z.boolean(),
      acceptingOrders: z
        .boolean()
        .openapi({ description: 'ASAP orders possible now: open, not paused, before last order' }),
      closesAt: instant,
      lastOrderAt: instant,
      nextOpenAt: instant,
    })
    .nullable()
    .openapi({ description: 'null when the service is disabled' }),
);

const RestaurantStatusSchema = registry.register(
  'RestaurantComputedStatus',
  z.object({
    state: z.enum(['open', 'closed', 'paused', 'hidden']),
    pausedUntil: instant,
    delivery: ServiceStatusSchema,
    pickup: ServiceStatusSchema,
    nextOpenAt: instant,
  }),
);

const WeeklyIntervalSchema = registry.register(
  'OpeningInterval',
  z.object({
    weekday: z.number().int().openapi({ description: 'ISO weekday, 1 = Monday' }),
    service: z.enum(HOURS_SERVICES),
    opensAt: z.string().openapi({ example: '17:00' }),
    closesAt: z
      .string()
      .openapi({ example: '02:00', description: 'Not after opensAt = crosses midnight' }),
  }),
);

const SpecialHoursSchema = registry.register(
  'SpecialHours',
  z.object({
    id: z.uuid(),
    date: z.string(),
    service: z.enum(HOURS_SERVICES),
    closed: z.boolean(),
    opensAt: z.string().nullable(),
    closesAt: z.string().nullable(),
    note: z.string().nullable(),
  }),
);

const CuisineSchema = registry.register(
  'Cuisine',
  z.object({ code: z.string(), nameDa: z.string(), nameEn: z.string() }),
);

const ImageFileSchema = z.object({
  width: z.number().int(),
  height: z.number().int(),
  webp: z.string(),
  avif: z.string(),
  jpeg: z.string().optional().openapi({ description: 'full only' }),
});
export const ImageSchema = registry.register(
  'Image',
  z
    .object({ thumb: ImageFileSchema, card: ImageFileSchema, full: ImageFileSchema })
    .nullable()
    .openapi({
      description:
        'CDN URLs per variant (longest side 160 / 480 / 1200 px; banners and app images: 1920 px for `full`)',
    }),
);

/** The cuisine list also carries the image super admins chose for each. */
const CuisineListItemSchema = registry.register(
  'CuisineListItem',
  z.object({ code: z.string(), nameDa: z.string(), nameEn: z.string(), image: ImageSchema }),
);

const publicFields = {
  logo: ImageSchema,
  cover: ImageSchema,
  id: z.uuid(),
  slug: z.string(),
  name: z.string(),
  descriptionDa: z.string().nullable(),
  descriptionEn: z.string().nullable(),
  phone: z.string().nullable(),
  address: z.object({ street: z.string(), postcode: z.string(), city: z.string() }).nullable(),
  location: z.object({ lat: z.number(), lng: z.number() }).nullable(),
  deliveryEnabled: z.boolean(),
  pickupEnabled: z.boolean(),
  prepMinutes: z.number().int(),
  acceptScheduledWhenPaused: z.boolean(),
  cuisines: z.array(CuisineSchema),
  rating: z
    .object({ average: z.number(), count: z.number().int() })
    .nullable()
    .openapi({ description: 'F23: from 5 reviews in the last 12 months; null below' }),
  openingHours: z.array(WeeklyIntervalSchema),
  specialHours: z.array(SpecialHoursSchema),
};

const MerchantRestaurantSchema = registry.register(
  'MerchantRestaurant',
  z.object({
    ...publicFields,
    merchantId: z.uuid(),
    status: z.enum(RESTAURANT_STATUSES),
    lastOrderMinutes: z.number().int(),
    pausedUntil: instant,
    pauseReason: z.string().nullable(),
    computedStatus: RestaurantStatusSchema,
    roles: z.array(TenantRoleSchema),
    permissions: z.array(PermissionSchema),
  }),
);

const PublicRestaurantSchema = registry.register(
  'PublicRestaurant',
  z.object({ ...publicFields, status: RestaurantStatusSchema }),
);

const RestaurantStateSchema = registry.register(
  'RestaurantState',
  z.object({
    id: z.uuid(),
    status: z.enum(RESTAURANT_STATUSES),
    pausedUntil: instant,
    pauseReason: z.string().nullable(),
    prepMinutes: z.number().int(),
  }),
);

const notFound = { 404: problemResponse('NOT_FOUND') };
const hoursList = json(z.object({ intervals: z.array(WeeklyIntervalSchema) }));

// ---------- Merchant paths ----------

registry.registerPath({
  ...route('restaurant.get'),
  summary: 'One of my restaurants: profile, hours, special hours and computed status',
  description:
    'Restaurants of other merchants, and of my merchant that I am not assigned to, return 404 (never 403).',
  request: { params: restaurantParams },
  responses: {
    200: { description: 'Restaurant', ...json(MerchantRestaurantSchema) },
    ...notFound,
    ...tenantErrors,
  },
});

registry.registerPath({
  ...route('restaurant.update'),
  summary: 'Update the profile (partial)',
  description:
    'While the restaurant is a draft, the slug follows name + city; it is frozen once live. ' +
    'The pin must be within 200 m of the geocoded address (F09).',
  request: { params: restaurantParams, body: json(updateRestaurantBody) },
  responses: {
    200: { description: 'Updated', ...json(MerchantRestaurantSchema) },
    400: problemResponse(
      'VALIDATION_FAILED, PHONE_INVALID, UNKNOWN_CUISINE, PIN_TOO_FAR, MEDIA_NOT_FOUND, MEDIA_WRONG_PURPOSE, MEDIA_NOT_READY',
    ),
    409: problemResponse(
      'RESTAURANT_SUSPENDED, NO_SERVICE_ENABLED, ADDRESS_REQUIRED, LOGO_REQUIRED, MEDIA_IN_USE',
    ),
    ...notFound,
    ...tenantErrors,
  },
});

registry.registerPath({
  ...route('hours.get'),
  summary: 'Weekly opening hours',
  request: { params: restaurantParams },
  responses: { 200: { description: 'Hours', ...hoursList }, ...notFound, ...tenantErrors },
});

registry.registerPath({
  ...route('hours.put'),
  summary: 'Replace the whole week atomically',
  request: { params: restaurantParams, body: json(openingHoursBody) },
  responses: {
    200: { description: 'Saved', ...hoursList },
    400: problemResponse('VALIDATION_FAILED, HOURS_OVERLAP, INVALID_INTERVAL'),
    409: problemResponse('OPENING_HOURS_REQUIRED (live restaurant, empty week)'),
    ...notFound,
    ...tenantErrors,
  },
});

registry.registerPath({
  ...route('special.list'),
  summary: 'Upcoming special hours (holidays, closures)',
  request: { params: restaurantParams },
  responses: {
    200: {
      description: 'Special hours',
      ...json(z.object({ items: z.array(SpecialHoursSchema) })),
    },
    ...notFound,
    ...tenantErrors,
  },
});

registry.registerPath({
  ...route('special.create'),
  summary: 'Add special hours for a date (replaces the weekly hours of that service that day)',
  request: { params: restaurantParams, body: json(specialHoursBody) },
  responses: {
    201: { description: 'Added', ...json(SpecialHoursSchema) },
    400: problemResponse('VALIDATION_FAILED, INVALID_DATE, HOURS_OVERLAP, SPECIAL_HOURS_CONFLICT'),
    ...notFound,
    ...tenantErrors,
  },
});

registry.registerPath({
  ...route('special.delete'),
  summary: 'Remove special hours',
  request: { params: restaurantParams.extend({ specialHoursId: z.uuid() }) },
  responses: { 204: { description: 'Removed' }, ...notFound, ...tenantErrors },
});

registry.registerPath({
  ...route('restaurant.pause'),
  summary: 'Pause ASAP orders (busy) for some minutes or until a time, at most 12 hours',
  request: { params: restaurantParams, body: json(pauseBody) },
  responses: {
    200: { description: 'Paused', ...json(RestaurantStateSchema) },
    400: problemResponse('VALIDATION_FAILED, INVALID_PAUSE'),
    409: problemResponse('RESTAURANT_NOT_LIVE'),
    ...notFound,
    ...tenantErrors,
  },
});

registry.registerPath({
  ...route('restaurant.resume'),
  summary:
    'End a pause. A restaurant in status "paused" goes live only if all go-live checks pass.',
  request: { params: restaurantParams },
  responses: {
    200: { description: 'Resumed', ...json(RestaurantStateSchema) },
    409: problemResponse('RESTAURANT_NOT_LIVE, GO_LIVE_BLOCKED (with blockers)'),
    ...notFound,
    ...tenantErrors,
  },
});

registry.registerPath({
  ...route('restaurant.prepTime'),
  summary: 'Busy mode: current preparation time (drives ETAs)',
  request: { params: restaurantParams, body: json(prepTimeBody) },
  responses: {
    200: { description: 'Saved', ...json(RestaurantStateSchema) },
    ...notFound,
    ...tenantErrors,
  },
});

// ---------- Public paths ----------

const eta = { etaMin: z.number().int().nullable(), etaMax: z.number().int().nullable() };
const EligibilitySchema = registry.register(
  'RestaurantEligibility',
  z.object({
    delivery: z.object({
      ok: z.boolean(),
      reason: z.enum(['DELIVERY_DISABLED', 'OUT_OF_AREA']).nullable(),
      deliveryFeeOre: z.number().int().nullable(),
      minOrderOre: z.number().int().nullable(),
      ...eta,
    }),
    pickup: z.object({
      ok: z.boolean(),
      reason: z.enum(['PICKUP_DISABLED']).nullable(),
      distanceM: z.number().int().nullable(),
      ...eta,
    }),
  }),
);

registry.registerPath({
  method: 'get',
  path: '/api/v1/restaurants/{slug}',
  tags: ['Public'],
  summary: 'Restaurant page: profile, hours and computed status (Europe/Copenhagen)',
  description:
    'Live and paused restaurants only; drafts and suspended restaurants are 404. ' +
    'Cache-Control: public, max-age=5. With `lat` and `lng` (F11) the answer adds `eligibility` ' +
    'for that point and is `private, no-store`; the query is not logged.',
  request: { params: z.object({ slug: z.string() }), query: restaurantDetailQuery },
  responses: {
    200: {
      description: 'Restaurant',
      ...json(
        PublicRestaurantSchema.extend({
          loyalty: PublicLoyaltySchema.nullable().openapi({
            description: 'F40: the stamp card; null without one',
          }),
          eligibility: EligibilitySchema.optional(),
        }),
      ),
    },
    ...notFound,
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/v1/cuisines',
  tags: ['Public'],
  summary: 'Cuisine tags (da/en)',
  responses: {
    200: { description: 'Cuisines', ...json(z.object({ items: z.array(CuisineListItemSchema) })) },
  },
});

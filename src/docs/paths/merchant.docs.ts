import { z } from 'zod';
import { MERCHANT_PERMISSIONS } from '../../config/permissions.js';
import { MERCHANT_STATUSES, RESTAURANT_STATUSES, STAFF_ROLES } from '../../models/merchants.js';
import {
  MERCHANT_BASE_PATH,
  MERCHANT_ROUTES,
  type MerchantRouteId,
} from '../../routes/merchant/merchant-route-table.js';
import { APPLICATION_STATUSES, POS_DEVICE_STATUSES } from '../../models/onboarding.js';
import { merchantActivityQuery } from '../../validators/audit.validators.js';
import {
  applyBody,
  createRestaurantBody,
  posClaimBody,
} from '../../validators/onboarding.validators.js';
import { problemResponse, registry } from '../registry.js';

export const TenantRoleSchema = z.enum([...STAFF_ROLES, 'owner']);
const PermissionSchema = registry.register('MerchantPermission', z.enum(MERCHANT_PERMISSIONS));

const RestaurantAccessSchema = registry.register(
  'RestaurantAccess',
  z.object({
    id: z.uuid(),
    name: z.string(),
    slug: z.string(),
    status: z.enum(RESTAURANT_STATUSES),
    roles: z.array(TenantRoleSchema),
    permissions: z.array(PermissionSchema),
  }),
);

const MerchantMeSchema = registry.register(
  'MerchantMe',
  z.object({
    merchant: z.object({ id: z.uuid(), name: z.string(), status: z.enum(MERCHANT_STATUSES) }),
    membershipId: z.uuid(),
    isOwner: z.boolean(),
    restaurants: z.array(RestaurantAccessSchema),
  }),
);

const RestaurantSchema = registry.register(
  'MerchantRestaurant',
  z.object({
    id: z.uuid(),
    merchantId: z.uuid(),
    name: z.string(),
    slug: z.string(),
    status: z.enum(RESTAURANT_STATUSES),
    roles: z.array(TenantRoleSchema),
    permissions: z.array(PermissionSchema),
  }),
);

const json = (schema: z.ZodType) => ({ content: { 'application/json': { schema } } });
const restaurantParams = z.object({ restaurantId: z.uuid() });

/** OpenAPI path + `x-permissions` straight from the route table, so docs cannot drift. */
function route(id: MerchantRouteId) {
  const spec = MERCHANT_ROUTES.find((r) => r.id === id)!;
  return {
    method: spec.method,
    path: MERCHANT_BASE_PATH + spec.path.replace(/:(\w+)/g, '{$1}'),
    tags: ['Merchant'],
    'x-permissions': spec.permission ? [spec.permission] : [],
    'x-tenant-scope': spec.scope,
  };
}

const tenantErrors = {
  401: problemResponse('UNAUTHORIZED'),
  403: problemResponse('FORBIDDEN, MERCHANT_SUSPENDED'),
};

registry.registerPath({
  ...route('merchant.me'),
  summary: 'My merchant, role and restaurants (with my permissions per restaurant)',
  responses: {
    200: { description: 'Merchant access', ...json(MerchantMeSchema) },
    ...tenantErrors,
  },
});

registry.registerPath({
  ...route('restaurant.get'),
  summary: 'One of my restaurants',
  description:
    'Restaurants of other merchants, and of my merchant that I am not assigned to, return 404 (never 403).',
  request: { params: restaurantParams },
  responses: {
    200: { description: 'Restaurant', ...json(RestaurantSchema) },
    404: problemResponse('NOT_FOUND'),
    ...tenantErrors,
  },
});

// ---------- Activity (F04) ----------

const ActivityEntrySchema = registry.register(
  'ActivityEntry',
  z.object({
    id: z.uuid(),
    createdAt: z.string(),
    actor: z.object({
      userId: z.uuid().nullable(),
      role: z
        .string()
        .openapi({ description: 'owner, manager, cashier+kitchen, platform_support…' }),
      name: z.string().nullable(),
    }),
    action: z.string().openapi({ example: 'staff.roles_changed' }),
    entity: z.string(),
    entityId: z.string().nullable(),
    restaurantId: z.uuid().nullable(),
    before: z.record(z.string(), z.unknown()).nullable(),
    after: z.record(z.string(), z.unknown()).nullable(),
    reason: z.string().nullable(),
  }),
);

const activityPage = json(
  z.object({ items: z.array(ActivityEntrySchema), nextCursor: z.string().nullable() }),
);
const activityQuery = merchantActivityQuery;
const rangeErrors = problemResponse(
  'VALIDATION_FAILED, INVALID_RANGE, RANGE_TOO_LARGE, INVALID_CURSOR',
);

registry.registerPath({
  ...route('restaurant.activity'),
  summary: 'Audit trail of one restaurant (newest first)',
  description: 'Date range max 92 days, default the last 7 days. Paginate with `nextCursor`.',
  request: { params: restaurantParams, query: activityQuery },
  responses: {
    200: { description: 'Activity', ...activityPage },
    400: rangeErrors,
    404: problemResponse('NOT_FOUND'),
    ...tenantErrors,
  },
});

registry.registerPath({
  ...route('merchant.activity'),
  summary: 'Audit trail of the whole merchant, incl. staff changes and logins (owners)',
  request: { query: activityQuery },
  responses: {
    200: { description: 'Activity', ...activityPage },
    400: rangeErrors,
    ...tenantErrors,
  },
});

// ---------- Onboarding, terminals and restaurants (F05) ----------

const PosDeviceSchema = registry.register(
  'PosDevice',
  z.object({
    id: z.uuid(),
    provider: z.string(),
    serialNo: z.string(),
    status: z.enum(POS_DEVICE_STATUSES),
    restaurantId: z.uuid().nullable(),
    verifiedAt: z.string().nullable(),
    createdAt: z.string(),
  }),
);

const MyApplicationSchema = registry.register(
  'MyMerchantApplication',
  z.object({
    application: z.object({
      id: z.uuid(),
      status: z.enum(APPLICATION_STATUSES),
      submittedAt: z.string(),
      reviewedAt: z.string().nullable(),
      rejectionReason: z.string().nullable(),
    }),
    merchant: z.object({
      id: z.uuid(),
      name: z.string(),
      cvr: z.string(),
      status: z.enum(MERCHANT_STATUSES),
      cvrVerified: z.boolean(),
    }),
    posDevices: z.array(PosDeviceSchema),
    warnings: z.array(z.string()).openapi({ description: 'e.g. POS_NOT_FOUND (soft warning)' }),
  }),
);

const CvrCompanySchema = registry.register(
  'CvrCompany',
  z.object({
    cvr: z.string(),
    name: z.string(),
    address: z.object({ street: z.string(), postcode: z.string(), city: z.string() }),
    status: z.enum(['active', 'ceased']),
    companyType: z.string().nullable(),
  }),
);

const CreatedRestaurantSchema = z.object({
  id: z.uuid(),
  merchantId: z.uuid(),
  name: z.string(),
  slug: z.string(),
  status: z.enum(RESTAURANT_STATUSES),
});

const userErrors = { 401: problemResponse('UNAUTHORIZED') };

registry.registerPath({
  ...route('onboarding.cvrLookup'),
  summary: 'Look up a company in the CVR register (prefills the application)',
  description: 'Rate limited to 10 per minute per user.',
  request: { params: z.object({ cvr: z.string() }) },
  responses: {
    200: { description: 'Company', ...json(CvrCompanySchema) },
    400: problemResponse('CVR_INVALID'),
    404: problemResponse('CVR_NOT_FOUND'),
    429: problemResponse('RATE_LIMITED'),
    503: problemResponse('CVR_UNAVAILABLE (enter legalName and address manually)'),
    ...userErrors,
  },
});

registry.registerPath({
  ...route('onboarding.apply'),
  summary: 'Apply as a merchant (creates the merchant, owner membership and terminal claim)',
  description: `Requires a verified email and the current terms version. Applying again while pending returns the existing application (200).`,
  request: { body: json(applyBody) },
  responses: {
    201: { description: 'Application created', ...json(MyApplicationSchema) },
    200: { description: 'Existing pending application', ...json(MyApplicationSchema) },
    400: problemResponse(
      'CVR_INVALID, CVR_NOT_ACTIVE, CVR_DETAILS_REQUIRED, TERMS_NOT_ACCEPTED, POS_SERIAL_INVALID, PHONE_INVALID',
    ),
    403: problemResponse('EMAIL_NOT_VERIFIED'),
    409: problemResponse('MERCHANT_EXISTS, POS_SERIAL_CLAIMED, MEMBER_OF_OTHER_MERCHANT'),
    ...userErrors,
  },
});

registry.registerPath({
  ...route('onboarding.myApplication'),
  summary: 'My latest merchant application',
  responses: {
    200: { description: 'Application', ...json(MyApplicationSchema) },
    404: problemResponse('NOT_FOUND'),
    ...userErrors,
  },
});

registry.registerPath({
  ...route('pos.list'),
  summary: 'Terminals of my merchant',
  responses: {
    200: { description: 'Terminals', ...json(z.object({ items: z.array(PosDeviceSchema) })) },
    ...tenantErrors,
  },
});

registry.registerPath({
  ...route('pos.claim'),
  summary: 'Register an additional terminal (verified by our sales team)',
  request: { body: json(posClaimBody) },
  responses: {
    201: {
      description: 'Claimed',
      ...json(PosDeviceSchema.extend({ warnings: z.array(z.string()) })),
    },
    400: problemResponse('POS_SERIAL_INVALID'),
    409: problemResponse('POS_SERIAL_CLAIMED'),
    ...tenantErrors,
  },
});

registry.registerPath({
  ...route('restaurant.create'),
  summary: 'Create a restaurant (draft). The merchant must be verified.',
  request: { body: json(createRestaurantBody) },
  responses: {
    201: { description: 'Created', ...json(CreatedRestaurantSchema) },
    ...tenantErrors,
    403: problemResponse('FORBIDDEN, MERCHANT_SUSPENDED, MERCHANT_NOT_VERIFIED'),
  },
});

registry.registerPath({
  ...route('restaurant.goLiveCheck'),
  summary: 'What is missing before the restaurant can go live',
  request: { params: restaurantParams },
  responses: {
    200: {
      description: 'Checklist',
      ...json(
        z.object({
          status: z.enum(RESTAURANT_STATUSES),
          canGoLive: z.boolean(),
          blockers: z.array(z.string()).openapi({
            description:
              'RESTAURANT_SUSPENDED, MERCHANT_NOT_VERIFIED, NO_VERIFIED_POS (+ hours, menu, zones in later features)',
          }),
        }),
      ),
    },
    404: problemResponse('NOT_FOUND'),
    ...tenantErrors,
  },
});

registry.registerPath({
  ...route('restaurant.goLive'),
  summary: 'Make the restaurant visible to customers',
  request: { params: restaurantParams },
  responses: {
    200: { description: 'Live', ...json(CreatedRestaurantSchema) },
    404: problemResponse('NOT_FOUND'),
    409: problemResponse('GO_LIVE_BLOCKED (with blockers)'),
    ...tenantErrors,
  },
});

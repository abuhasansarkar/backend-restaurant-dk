import { z } from 'zod';
import { MERCHANT_PERMISSIONS } from '../../config/permissions.js';
import { MERCHANT_STATUSES, RESTAURANT_STATUSES, STAFF_ROLES } from '../../models/merchants.js';
import {
  MERCHANT_BASE_PATH,
  MERCHANT_ROUTES,
  type MerchantRouteId,
} from '../../routes/merchant/merchant-route-table.js';
import { merchantActivityQuery } from '../../validators/audit.validators.js';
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

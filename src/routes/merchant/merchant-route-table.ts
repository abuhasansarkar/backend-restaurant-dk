import type { MerchantPermission } from '../../config/permissions.js';

export interface MerchantRouteSpec {
  id: string;
  method: 'get' | 'post' | 'put' | 'patch' | 'delete';
  /** Relative to /api/v1/merchant. Restaurant-scoped paths start with /restaurants/:restaurantId. */
  path: string;
  scope: 'restaurant' | 'merchant';
  /** null = any active staff member of the merchant. */
  permission: MerchantPermission | null;
}

/**
 * Every merchant endpoint, in one table (F03 §10). The merchant router is built ONLY from this
 * table, so each route gets tenantScope + authorize, and the cross-tenant test matrix covers new
 * routes automatically. Features add rows here and a handler with the same id.
 */
export const MERCHANT_ROUTES = [
  { id: 'merchant.me', method: 'get', path: '/me', scope: 'merchant', permission: null },
  {
    id: 'restaurant.get',
    method: 'get',
    path: '/restaurants/:restaurantId',
    scope: 'restaurant',
    permission: 'restaurant.read',
  },
  {
    id: 'restaurant.activity',
    method: 'get',
    path: '/restaurants/:restaurantId/activity',
    scope: 'restaurant',
    permission: 'activity.read',
  },
  {
    id: 'merchant.activity',
    method: 'get',
    path: '/activity',
    scope: 'merchant',
    permission: 'merchant.activity.read',
  },
] as const satisfies readonly MerchantRouteSpec[];

export type MerchantRouteId = (typeof MERCHANT_ROUTES)[number]['id'];

export const RESTAURANT_PARAM = 'restaurantId';
export const MERCHANT_BASE_PATH = '/api/v1/merchant';

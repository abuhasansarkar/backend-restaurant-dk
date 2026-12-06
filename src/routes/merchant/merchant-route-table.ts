import type { MerchantPermission } from '../../config/permissions.js';

export interface MerchantRouteSpec {
  id: string;
  method: 'get' | 'post' | 'put' | 'patch' | 'delete';
  /** Relative to /api/v1/merchant. Restaurant-scoped paths start with /restaurants/:restaurantId. */
  path: string;
  /**
   * restaurant: tenantScope on :restaurantId (404 outside access) · merchant: any staff member of
   * the merchant · user: any signed-in user (onboarding only, before a membership exists).
   */
  scope: 'restaurant' | 'merchant' | 'user';
  /** null = any active staff member of the merchant. */
  permission: MerchantPermission | null;
}

/**
 * Every merchant endpoint, in one table (F03 §10). The merchant router is built ONLY from this
 * table, so each route gets tenantScope + authorize, and the cross-tenant test matrix covers new
 * routes automatically. Features add rows here and a handler with the same id.
 */
export const MERCHANT_ROUTES = [
  // --- Onboarding (F05): signed-in users, no membership yet ---
  {
    id: 'onboarding.cvrLookup',
    method: 'get',
    path: '/cvr-lookup/:cvr',
    scope: 'user',
    permission: null,
  },
  {
    id: 'onboarding.apply',
    method: 'post',
    path: '/applications',
    scope: 'user',
    permission: null,
  },
  {
    id: 'onboarding.myApplication',
    method: 'get',
    path: '/applications/me',
    scope: 'user',
    permission: null,
  },
  // --- Merchant level ---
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
  // --- Terminals and restaurants (F05) ---
  {
    id: 'pos.list',
    method: 'get',
    path: '/pos-devices',
    scope: 'merchant',
    permission: 'merchant.settings.write',
  },
  {
    id: 'pos.claim',
    method: 'post',
    path: '/pos-devices',
    scope: 'merchant',
    permission: 'merchant.settings.write',
  },
  {
    id: 'restaurant.create',
    method: 'post',
    path: '/restaurants',
    scope: 'merchant',
    permission: 'merchant.settings.write',
  },
  {
    id: 'restaurant.goLiveCheck',
    method: 'get',
    path: '/restaurants/:restaurantId/go-live-check',
    scope: 'restaurant',
    permission: 'restaurant.write',
  },
  {
    id: 'restaurant.goLive',
    method: 'post',
    path: '/restaurants/:restaurantId/go-live',
    scope: 'restaurant',
    permission: 'restaurant.write',
  },
] as const satisfies readonly MerchantRouteSpec[];

export type MerchantRouteId = (typeof MERCHANT_ROUTES)[number]['id'];

export const RESTAURANT_PARAM = 'restaurantId';
export const MERCHANT_BASE_PATH = '/api/v1/merchant';

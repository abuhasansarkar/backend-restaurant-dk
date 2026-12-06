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
  // --- Profile, hours and status (F06) ---
  {
    id: 'restaurant.update',
    method: 'patch',
    path: '/restaurants/:restaurantId',
    scope: 'restaurant',
    permission: 'restaurant.write',
  },
  {
    id: 'hours.get',
    method: 'get',
    path: '/restaurants/:restaurantId/opening-hours',
    scope: 'restaurant',
    permission: 'restaurant.read',
  },
  {
    id: 'hours.put',
    method: 'put',
    path: '/restaurants/:restaurantId/opening-hours',
    scope: 'restaurant',
    permission: 'restaurant.hours.write',
  },
  {
    id: 'special.list',
    method: 'get',
    path: '/restaurants/:restaurantId/special-hours',
    scope: 'restaurant',
    permission: 'restaurant.read',
  },
  {
    id: 'special.create',
    method: 'post',
    path: '/restaurants/:restaurantId/special-hours',
    scope: 'restaurant',
    permission: 'restaurant.hours.write',
  },
  {
    id: 'special.delete',
    method: 'delete',
    path: '/restaurants/:restaurantId/special-hours/:specialHoursId',
    scope: 'restaurant',
    permission: 'restaurant.hours.write',
  },
  {
    id: 'restaurant.pause',
    method: 'post',
    path: '/restaurants/:restaurantId/pause',
    scope: 'restaurant',
    permission: 'restaurant.pause',
  },
  {
    id: 'restaurant.resume',
    method: 'post',
    path: '/restaurants/:restaurantId/resume',
    scope: 'restaurant',
    permission: 'restaurant.pause',
  },
  {
    id: 'restaurant.prepTime',
    method: 'patch',
    path: '/restaurants/:restaurantId/prep-time',
    scope: 'restaurant',
    permission: 'restaurant.pause',
  },
  // --- Uploads (F07) ---
  {
    id: 'media.presign',
    method: 'post',
    path: '/restaurants/:restaurantId/uploads/presign',
    scope: 'restaurant',
    permission: 'media.upload',
  },
  {
    id: 'media.complete',
    method: 'post',
    path: '/restaurants/:restaurantId/uploads/:mediaId/complete',
    scope: 'restaurant',
    permission: 'media.upload',
  },
  {
    id: 'media.get',
    method: 'get',
    path: '/restaurants/:restaurantId/uploads/:mediaId',
    scope: 'restaurant',
    permission: 'restaurant.read',
  },
  // --- Menu (F08) ---
  {
    id: 'menu.get',
    method: 'get',
    path: '/restaurants/:restaurantId/menu',
    scope: 'restaurant',
    permission: 'menu.read',
  },
  {
    id: 'menu.category.create',
    method: 'post',
    path: '/restaurants/:restaurantId/menu/categories',
    scope: 'restaurant',
    permission: 'menu.write',
  },
  {
    id: 'menu.category.order',
    method: 'put',
    path: '/restaurants/:restaurantId/menu/categories/order',
    scope: 'restaurant',
    permission: 'menu.write',
  },
  {
    id: 'menu.category.update',
    method: 'patch',
    path: '/restaurants/:restaurantId/menu/categories/:categoryId',
    scope: 'restaurant',
    permission: 'menu.write',
  },
  {
    id: 'menu.category.delete',
    method: 'delete',
    path: '/restaurants/:restaurantId/menu/categories/:categoryId',
    scope: 'restaurant',
    permission: 'menu.write',
  },
  {
    id: 'menu.item.order',
    method: 'put',
    path: '/restaurants/:restaurantId/menu/categories/:categoryId/items/order',
    scope: 'restaurant',
    permission: 'menu.write',
  },
  {
    id: 'menu.item.create',
    method: 'post',
    path: '/restaurants/:restaurantId/menu/items',
    scope: 'restaurant',
    permission: 'menu.write',
  },
  {
    id: 'menu.item.update',
    method: 'patch',
    path: '/restaurants/:restaurantId/menu/items/:itemId',
    scope: 'restaurant',
    permission: 'menu.write',
  },
  {
    id: 'menu.item.delete',
    method: 'delete',
    path: '/restaurants/:restaurantId/menu/items/:itemId',
    scope: 'restaurant',
    permission: 'menu.write',
  },
  {
    id: 'menu.item.groups',
    method: 'put',
    path: '/restaurants/:restaurantId/menu/items/:itemId/modifier-groups',
    scope: 'restaurant',
    permission: 'menu.write',
  },
  {
    id: 'menu.item.allergens',
    method: 'put',
    path: '/restaurants/:restaurantId/menu/items/:itemId/allergens',
    scope: 'restaurant',
    permission: 'menu.write',
  },
  {
    id: 'menu.item.availability',
    method: 'patch',
    path: '/restaurants/:restaurantId/menu/items/:itemId/availability',
    scope: 'restaurant',
    permission: 'menu.availability.write',
  },
  {
    id: 'menu.variant.create',
    method: 'post',
    path: '/restaurants/:restaurantId/menu/items/:itemId/variants',
    scope: 'restaurant',
    permission: 'menu.write',
  },
  {
    id: 'menu.variant.update',
    method: 'patch',
    path: '/restaurants/:restaurantId/menu/items/:itemId/variants/:variantId',
    scope: 'restaurant',
    permission: 'menu.write',
  },
  {
    id: 'menu.variant.delete',
    method: 'delete',
    path: '/restaurants/:restaurantId/menu/items/:itemId/variants/:variantId',
    scope: 'restaurant',
    permission: 'menu.write',
  },
  {
    id: 'menu.group.create',
    method: 'post',
    path: '/restaurants/:restaurantId/menu/modifier-groups',
    scope: 'restaurant',
    permission: 'menu.write',
  },
  {
    id: 'menu.group.update',
    method: 'patch',
    path: '/restaurants/:restaurantId/menu/modifier-groups/:groupId',
    scope: 'restaurant',
    permission: 'menu.write',
  },
  {
    id: 'menu.group.delete',
    method: 'delete',
    path: '/restaurants/:restaurantId/menu/modifier-groups/:groupId',
    scope: 'restaurant',
    permission: 'menu.write',
  },
  {
    id: 'menu.option.create',
    method: 'post',
    path: '/restaurants/:restaurantId/menu/modifier-groups/:groupId/options',
    scope: 'restaurant',
    permission: 'menu.write',
  },
  {
    id: 'menu.option.update',
    method: 'patch',
    path: '/restaurants/:restaurantId/menu/modifier-groups/:groupId/options/:optionId',
    scope: 'restaurant',
    permission: 'menu.write',
  },
  {
    id: 'menu.option.delete',
    method: 'delete',
    path: '/restaurants/:restaurantId/menu/modifier-groups/:groupId/options/:optionId',
    scope: 'restaurant',
    permission: 'menu.write',
  },
  {
    id: 'menu.option.availability',
    method: 'patch',
    path: '/restaurants/:restaurantId/menu/modifier-options/:optionId/availability',
    scope: 'restaurant',
    permission: 'menu.availability.write',
  },
  {
    id: 'menu.import',
    method: 'post',
    path: '/restaurants/:restaurantId/menu/import',
    scope: 'restaurant',
    permission: 'menu.write',
  },
  // --- Delivery zones (F10) ---
  {
    id: 'zone.list',
    method: 'get',
    path: '/restaurants/:restaurantId/delivery-zones',
    scope: 'restaurant',
    permission: 'restaurant.read',
  },
  {
    id: 'zone.create',
    method: 'post',
    path: '/restaurants/:restaurantId/delivery-zones',
    scope: 'restaurant',
    permission: 'zone.write',
  },
  {
    id: 'zone.testPoint',
    method: 'post',
    path: '/restaurants/:restaurantId/delivery-zones/test-point',
    scope: 'restaurant',
    permission: 'restaurant.read',
  },
  {
    id: 'zone.update',
    method: 'patch',
    path: '/restaurants/:restaurantId/delivery-zones/:zoneId',
    scope: 'restaurant',
    permission: 'zone.write',
  },
  {
    id: 'zone.delete',
    method: 'delete',
    path: '/restaurants/:restaurantId/delivery-zones/:zoneId',
    scope: 'restaurant',
    permission: 'zone.write',
  },
  {
    id: 'zone.activate',
    method: 'post',
    path: '/restaurants/:restaurantId/delivery-zones/:zoneId/activate',
    scope: 'restaurant',
    permission: 'zone.toggle',
  },
  {
    id: 'zone.deactivate',
    method: 'post',
    path: '/restaurants/:restaurantId/delivery-zones/:zoneId/deactivate',
    scope: 'restaurant',
    permission: 'zone.toggle',
  },
  // --- Orders (F14) ---
  {
    id: 'order.list',
    method: 'get',
    path: '/restaurants/:restaurantId/orders',
    scope: 'restaurant',
    permission: 'order.read',
  },
  {
    id: 'order.get',
    method: 'get',
    path: '/restaurants/:restaurantId/orders/:orderId',
    scope: 'restaurant',
    permission: 'order.read',
  },
  {
    id: 'order.accept',
    method: 'post',
    path: '/restaurants/:restaurantId/orders/:orderId/accept',
    scope: 'restaurant',
    permission: 'order.accept',
  },
  {
    id: 'order.reject',
    method: 'post',
    path: '/restaurants/:restaurantId/orders/:orderId/reject',
    scope: 'restaurant',
    permission: 'order.reject',
  },
  {
    // Per target: order.status.write; picked_up also order.handover, cancel also order.cancel.
    id: 'order.status',
    method: 'post',
    path: '/restaurants/:restaurantId/orders/:orderId/status',
    scope: 'restaurant',
    permission: 'order.status.write',
  },
  // --- Staff (F15). Merchant-level rows: the service limits managers to their restaurants. ---
  {
    id: 'staff.list',
    method: 'get',
    path: '/restaurants/:restaurantId/staff',
    scope: 'restaurant',
    permission: 'staff.read',
  },
  {
    id: 'staff.invite',
    method: 'post',
    path: '/staff/invites',
    scope: 'merchant',
    permission: 'staff.write',
  },
  {
    id: 'staff.inviteResend',
    method: 'post',
    path: '/staff/invites/:inviteId/resend',
    scope: 'merchant',
    permission: 'staff.write',
  },
  {
    id: 'staff.inviteRevoke',
    method: 'delete',
    path: '/staff/invites/:inviteId',
    scope: 'merchant',
    permission: 'staff.write',
  },
  {
    id: 'staff.roles',
    method: 'patch',
    path: '/staff/:membershipId/roles',
    scope: 'merchant',
    permission: 'staff.write',
  },
  {
    id: 'staff.deactivate',
    method: 'post',
    path: '/staff/:membershipId/deactivate',
    scope: 'merchant',
    permission: 'staff.write',
  },
  {
    id: 'staff.reactivate',
    method: 'post',
    path: '/staff/:membershipId/reactivate',
    scope: 'merchant',
    permission: 'staff.write',
  },
  {
    id: 'device.create',
    method: 'post',
    path: '/restaurants/:restaurantId/devices',
    scope: 'restaurant',
    permission: 'staff.write',
  },
  {
    id: 'device.pairingCode',
    method: 'post',
    path: '/restaurants/:restaurantId/devices/:deviceId/pairing-code',
    scope: 'restaurant',
    permission: 'staff.write',
  },
  {
    id: 'device.revoke',
    method: 'delete',
    path: '/restaurants/:restaurantId/devices/:deviceId',
    scope: 'restaurant',
    permission: 'staff.write',
  },
  // --- Delivery (F16): the restaurant's side. Drivers use /api/v1/delivery. ---
  {
    id: 'delivery.drivers',
    method: 'get',
    path: '/restaurants/:restaurantId/drivers',
    scope: 'restaurant',
    permission: 'delivery.manage',
  },
  {
    id: 'delivery.assign',
    method: 'post',
    path: '/restaurants/:restaurantId/orders/:orderId/assign',
    scope: 'restaurant',
    permission: 'delivery.manage',
  },
  {
    id: 'delivery.unassign',
    method: 'post',
    path: '/restaurants/:restaurantId/orders/:orderId/unassign',
    scope: 'restaurant',
    permission: 'delivery.manage',
  },
  {
    id: 'delivery.retry',
    method: 'post',
    path: '/restaurants/:restaurantId/orders/:orderId/delivery-retry',
    scope: 'restaurant',
    permission: 'delivery.resolve',
  },
  {
    id: 'delivery.close',
    method: 'post',
    path: '/restaurants/:restaurantId/orders/:orderId/delivery-close',
    scope: 'restaurant',
    permission: 'delivery.resolve',
  },
  // --- Payments (F17): counter payments, offline refunds, driver cash, summaries. ---
  {
    id: 'payment.markPaid',
    method: 'post',
    path: '/restaurants/:restaurantId/orders/:orderId/mark-paid',
    scope: 'restaurant',
    permission: 'order.payment.mark_paid',
  },
  {
    id: 'payment.refund',
    method: 'post',
    path: '/restaurants/:restaurantId/orders/:orderId/refunds',
    scope: 'restaurant',
    permission: 'payment.manage',
  },
  {
    id: 'payment.shifts',
    method: 'get',
    path: '/restaurants/:restaurantId/shifts',
    scope: 'restaurant',
    permission: 'cash.reconcile',
  },
  {
    id: 'payment.shift',
    method: 'get',
    path: '/restaurants/:restaurantId/shifts/:shiftId',
    scope: 'restaurant',
    permission: 'cash.reconcile',
  },
  {
    id: 'payment.reconcile',
    method: 'post',
    path: '/restaurants/:restaurantId/shifts/:shiftId/reconcile',
    scope: 'restaurant',
    permission: 'cash.reconcile',
  },
  {
    id: 'payment.adjust',
    method: 'post',
    path: '/restaurants/:restaurantId/shifts/:shiftId/adjustments',
    scope: 'restaurant',
    permission: 'cash.adjust',
  },
  {
    id: 'payment.summary',
    method: 'get',
    path: '/restaurants/:restaurantId/payments/summary',
    scope: 'restaurant',
    permission: 'report.read',
  },
  {
    id: 'payment.export',
    method: 'get',
    path: '/restaurants/:restaurantId/payments/export',
    scope: 'restaurant',
    permission: 'report.read',
  },
] as const satisfies readonly MerchantRouteSpec[];

export type MerchantRouteId = (typeof MERCHANT_ROUTES)[number]['id'];

export const RESTAURANT_PARAM = 'restaurantId';
export const MERCHANT_BASE_PATH = '/api/v1/merchant';

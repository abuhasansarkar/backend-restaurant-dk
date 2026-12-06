import { describe, expect, it } from 'vitest';
import {
  ADMIN_PERMISSIONS,
  adminHasPermission,
  adminPermissions,
  MERCHANT_PERMISSIONS,
  permissionsForRoles,
  roleHasPermission,
} from '../../src/config/permissions.js';
import { STAFF_ROLES } from '../../src/models/merchants.js';
import { ADMIN_ROLES } from '../../src/models/users.js';
import { assertRouteSpec } from '../../src/routes/merchant/merchant.routes.js';
import { MERCHANT_ROUTES } from '../../src/routes/merchant/merchant-route-table.js';

describe('merchant permission table', () => {
  it('matches the reviewed role × permission matrix', () => {
    // Any change to who-may-do-what shows up as a snapshot diff in code review.
    const matrix = Object.fromEntries(
      (['owner', ...STAFF_ROLES] as const).map((role) => [
        role,
        MERCHANT_PERMISSIONS.filter((p) => roleHasPermission(role, p)),
      ]),
    );
    expect(matrix).toMatchSnapshot();
  });

  it('gives owners everything', () => {
    expect(permissionsForRoles(['owner'])).toEqual([...MERCHANT_PERMISSIONS]);
  });

  it('keeps drivers to their own deliveries', () => {
    expect(permissionsForRoles(['driver'])).toEqual(['restaurant.read', 'delivery.own']);
  });

  it('enforces the key separations from F03 §3', () => {
    expect(roleHasPermission('kitchen', 'order.accept')).toBe(true);
    expect(roleHasPermission('kitchen', 'order.reject')).toBe(false);
    expect(roleHasPermission('kitchen', 'order.payment.mark_paid')).toBe(false);
    expect(roleHasPermission('cashier', 'order.payment.mark_paid')).toBe(true);
    expect(roleHasPermission('cashier', 'menu.write')).toBe(false);
    expect(roleHasPermission('cashier', 'menu.availability.write')).toBe(true);
    expect(roleHasPermission('cashier', 'staff.write')).toBe(false);
    expect(roleHasPermission('manager', 'staff.write')).toBe(true);
    expect(roleHasPermission('manager', 'merchant.settings.write')).toBe(false);
    for (const role of STAFF_ROLES)
      expect(roleHasPermission(role, 'merchant.settings.write')).toBe(false);
  });

  it('combines roles held in the same restaurant', () => {
    expect(permissionsForRoles(['kitchen', 'driver'])).toContain('delivery.own');
    expect(permissionsForRoles(['kitchen', 'driver'])).toContain('order.accept');
  });
});

describe('admin permission table', () => {
  it('matches the reviewed admin matrix', () => {
    expect(Object.fromEntries(ADMIN_ROLES.map((r) => [r, adminPermissions(r)]))).toMatchSnapshot();
  });

  it('gives super everything; support cannot change menus, prices or settings', () => {
    expect(adminPermissions('super')).toEqual([...ADMIN_PERMISSIONS]);
    expect(adminHasPermission('support', 'admin.order.read')).toBe(true);
    expect(adminHasPermission('support', 'admin.order.cancel')).toBe(true);
    expect(adminHasPermission('support', 'admin.catalog.write')).toBe(false);
    expect(adminHasPermission('support', 'admin.settings.write')).toBe(false);
    expect(adminHasPermission('sales', 'admin.merchant.review')).toBe(true);
    expect(adminHasPermission('sales', 'admin.order.read')).toBe(false);
  });
});

describe('merchant route table', () => {
  it('follows the scoping convention and has unique ids and paths', () => {
    for (const spec of MERCHANT_ROUTES) expect(() => assertRouteSpec(spec)).not.toThrow();
    const ids = MERCHANT_ROUTES.map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
    const keys = MERCHANT_ROUTES.map((r) => `${r.method} ${r.path}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('rejects a restaurant route without the restaurant parameter', () => {
    expect(() =>
      assertRouteSpec({
        id: 'x',
        method: 'get',
        path: '/orders',
        scope: 'restaurant',
        permission: null,
      }),
    ).toThrow(/restaurant scope/);
    expect(() =>
      assertRouteSpec({
        id: 'y',
        method: 'get',
        path: '/restaurants/:restaurantId',
        scope: 'merchant',
        permission: null,
      }),
    ).toThrow(/merchant scope/);
  });
});

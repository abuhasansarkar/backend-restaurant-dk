import type { StaffRole } from '../models/merchants.js';
import type { AdminRole } from '../models/users.js';

/**
 * THE permission table (F03 §3). Routes require named permissions, never raw role names.
 * Changing who may do what is a one-line change here, reviewed like any security change.
 *
 * Merchant permissions are checked per restaurant. A merchant owner has every merchant
 * permission in every restaurant of the merchant.
 */
export const MERCHANT_PERMISSIONS = [
  'restaurant.read',
  'restaurant.write', // profile, settings (F06)
  'restaurant.hours.write',
  'restaurant.pause', // pause/resume, busy mode, prep time
  'media.upload', // images; attaching them still needs restaurant.write / menu.write (F07)
  'zone.write', // create, redraw, price, delete delivery zones (F10)
  'zone.toggle', // switch a zone on or off, e.g. a rush-hour outer zone (F10)
  'menu.read',
  'menu.write',
  'menu.availability.write', // sold out / back in stock
  'order.read',
  'order.accept',
  'order.reject',
  'order.status.write', // preparing / ready
  'order.handover', // ready → picked up at the counter (F14)
  'order.cancel', // cancel an accepted order, with a reason (F14)
  'order.payment.mark_paid', // paid at the counter (pickup orders, F17)
  'payment.manage', // offline refunds; payment corrections on delivery orders (F17)
  'cash.reconcile', // driver shifts: expected vs handed-in cash (F17)
  'cash.adjust', // owner only: corrections after a shift is reconciled (F17)
  'delivery.manage', // assign drivers, see all tasks of the restaurant
  'delivery.own', // a driver's own tasks and shifts
  'delivery.resolve', // after a failed delivery: retry or close as failed (F16)
  'staff.read',
  'staff.write', // invite, change roles, remove (never owners, F15)
  'report.read',
  'activity.read', // audit trail of one restaurant (F04)
  'merchant.activity.read', // owner only: audit trail of the whole merchant, incl. staff changes
  'merchant.settings.write', // owner only: company, billing, owners
] as const;

export const ADMIN_PERMISSIONS = [
  'admin.merchant.read',
  'admin.merchant.review', // applications, POS verification, restaurant activation
  'admin.merchant.suspend',
  'admin.order.read',
  'admin.order.cancel', // with a reason
  'admin.customer.read',
  'admin.customer.block',
  'admin.complaint.manage',
  'admin.catalog.write', // menus/prices of any restaurant (super only, audited)
  'admin.settings.write', // feature flags, app settings
  'admin.user.manage', // admin accounts
  'admin.audit.read',
] as const;

export type MerchantPermission = (typeof MERCHANT_PERMISSIONS)[number];
export type AdminPermission = (typeof ADMIN_PERMISSIONS)[number];

const ALL_STAFF = ['manager', 'cashier', 'kitchen', 'driver'] as const;
const FLOOR = ['manager', 'cashier', 'kitchen'] as const;

/** Roles (besides owners) that hold each merchant permission. */
const MERCHANT_GRANTS: Record<MerchantPermission, readonly StaffRole[]> = {
  'restaurant.read': ALL_STAFF,
  'restaurant.write': ['manager'],
  'restaurant.hours.write': ['manager'],
  'restaurant.pause': ['manager', 'cashier'],
  'media.upload': ['manager'],
  'zone.write': ['manager'],
  'zone.toggle': ['manager', 'cashier'],
  'menu.read': FLOOR,
  'menu.write': ['manager'],
  'menu.availability.write': FLOOR,
  'order.read': FLOOR,
  'order.accept': FLOOR,
  'order.reject': ['manager', 'cashier'],
  'order.status.write': FLOOR,
  'order.handover': ['manager', 'cashier'],
  'order.cancel': ['manager'],
  'order.payment.mark_paid': ['manager', 'cashier'],
  'payment.manage': ['manager'],
  'cash.reconcile': ['manager'],
  'cash.adjust': [],
  'delivery.manage': ['manager', 'cashier'],
  'delivery.own': ['driver'],
  'delivery.resolve': ['manager'],
  'staff.read': ['manager'],
  'staff.write': ['manager'],
  'report.read': ['manager'],
  'activity.read': ['manager'],
  'merchant.activity.read': [],
  'merchant.settings.write': [],
};

const ADMIN_GRANTS: Record<AdminPermission, readonly AdminRole[]> = {
  'admin.merchant.read': ['super', 'support', 'sales'],
  'admin.merchant.review': ['super', 'sales'],
  'admin.merchant.suspend': ['super'],
  'admin.order.read': ['super', 'support'],
  'admin.order.cancel': ['super', 'support'],
  'admin.customer.read': ['super', 'support'],
  'admin.customer.block': ['super', 'support'],
  'admin.complaint.manage': ['super', 'support'],
  'admin.catalog.write': ['super'],
  'admin.settings.write': ['super'],
  'admin.user.manage': ['super'],
  'admin.audit.read': ['super', 'support'],
};

/**
 * What staff of a suspended merchant may still do (F03 §9): read their history and reports.
 * Everything else returns 403 MERCHANT_SUSPENDED.
 */
export const ALLOWED_WHEN_SUSPENDED: ReadonlySet<MerchantPermission> = new Set([
  'restaurant.read',
  'order.read',
  'report.read',
  'staff.read',
  'activity.read',
  'merchant.activity.read',
]);

export function roleHasPermission(role: StaffRole | 'owner', permission: MerchantPermission) {
  return role === 'owner' || MERCHANT_GRANTS[permission].includes(role);
}

export function permissionsForRoles(roles: readonly (StaffRole | 'owner')[]): MerchantPermission[] {
  return MERCHANT_PERMISSIONS.filter((p) => roles.some((r) => roleHasPermission(r, p)));
}

export function adminHasPermission(role: AdminRole, permission: AdminPermission) {
  return ADMIN_GRANTS[permission].includes(role);
}

export function adminPermissions(role: AdminRole): AdminPermission[] {
  return ADMIN_PERMISSIONS.filter((p) => adminHasPermission(role, p));
}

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
  'order.change', // remove, lower or replace items of an order (F34)
  'order.message', // the chat with the customer of an order (F38)
  'order.cancel', // cancel an accepted order, with a reason (F14)
  'order.payment.mark_paid', // paid at the counter (pickup orders, F17)
  'payment.manage', // offline refunds; payment corrections on delivery orders (F17)
  'cash.reconcile', // driver shifts: expected vs handed-in cash (F17)
  'cash.adjust', // owner only: corrections after a shift is reconciled (F17)
  'terminal.reconcile', // terminal transactions: review, match, unmatch (F24)
  'payment.account.manage', // owner only: the online payment account (PSP onboarding, F25)
  'coupon.manage', // discount codes (F27) and the stamp card (F40); the restaurant pays for them
  'delivery.manage', // assign drivers, see all tasks of the restaurant
  'delivery.own', // a driver's own tasks and shifts
  'delivery.resolve', // after a failed delivery: retry or close as failed (F16)
  'staff.read',
  'staff.write', // invite, change roles, remove (never owners, F15)
  'report.read',
  'report.export', // owner only: the orders CSV with customer names, monthly statements (F20)
  'review.read', // the restaurant's reviews and rating (F23)
  'review.reply', // one public reply per review; nobody on the merchant side can change or remove a review
  'activity.read', // audit trail of one restaurant (F04)
  'merchant.activity.read', // owner only: audit trail of the whole merchant, incl. staff changes
  'merchant.settings.write', // owner only: company, billing, owners
] as const;

export const ADMIN_PERMISSIONS = [
  'admin.dashboard.read', // live metrics and the cross-entity search (F21)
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
  'admin.support.session', // "act as support" in one restaurant's merchant screens (F21)
  'admin.review.moderate', // publish or hide reviews, with a reason (F23)
  'admin.payment.refund', // refund an online-paid order through the PSP, with a reason (F25)
  'admin.payment.read', // online payment sessions and connected accounts (SA08)
  'admin.statement.read', // every restaurant's monthly statements (SA09)
  'admin.export.dac7', // the yearly DAC7 seller file, with bank details (F29)
  'admin.outbox.replay', // list stuck or dead outbox events and replay them, with a reason (F30)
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
  'order.change': ['manager', 'cashier'],
  'order.message': ['manager', 'cashier'],
  'order.cancel': ['manager'],
  'order.payment.mark_paid': ['manager', 'cashier'],
  'payment.manage': ['manager'],
  'cash.reconcile': ['manager'],
  'cash.adjust': [],
  'terminal.reconcile': ['manager'],
  'payment.account.manage': [],
  'coupon.manage': ['manager'],
  'delivery.manage': ['manager', 'cashier'],
  'delivery.own': ['driver'],
  'delivery.resolve': ['manager'],
  'staff.read': ['manager'],
  'staff.write': ['manager'],
  'report.read': ['manager'],
  'report.export': [],
  'review.read': ['manager'],
  'review.reply': ['manager'],
  'activity.read': ['manager'],
  'merchant.activity.read': [],
  'merchant.settings.write': [],
};

const ADMIN_GRANTS: Record<AdminPermission, readonly AdminRole[]> = {
  'admin.dashboard.read': ['super', 'support', 'sales'],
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
  'admin.support.session': ['super', 'support'],
  'admin.review.moderate': ['super', 'support'],
  'admin.payment.refund': ['super', 'support'],
  'admin.payment.read': ['super', 'support'],
  'admin.statement.read': ['super'],
  'admin.export.dac7': ['super'],
  'admin.outbox.replay': ['super'],
};

/**
 * What an admin may do in a restaurant during a support session (F21 §3): the profile, hours,
 * menu and prices, zones, and reading orders and reports. Never staff, money or order actions
 * (support cancels orders through the admin API).
 */
export const SUPPORT_SESSION_PERMISSIONS: ReadonlySet<MerchantPermission> = new Set([
  'restaurant.read',
  'restaurant.write',
  'restaurant.hours.write',
  'restaurant.pause',
  'media.upload',
  'zone.write',
  'zone.toggle',
  'menu.read',
  'menu.write',
  'menu.availability.write',
  'order.read',
  'report.read',
  'review.read',
]);

/**
 * What staff of a suspended merchant may still do (F03 §9): read their history and reports.
 * Everything else returns 403 MERCHANT_SUSPENDED.
 */
export const ALLOWED_WHEN_SUSPENDED: ReadonlySet<MerchantPermission> = new Set([
  'restaurant.read',
  'order.read',
  'report.read',
  'report.export',
  'review.read',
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

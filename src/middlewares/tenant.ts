import type { Request, RequestHandler } from 'express';
import { z } from 'zod';
import {
  adminHasPermission,
  ALLOWED_WHEN_SUSPENDED,
  roleHasPermission,
  SUPPORT_SESSION_PERMISSIONS,
  type AdminPermission,
  type MerchantPermission,
} from '../config/permissions.js';
import type { AccessService, MerchantAccess, TenantRole } from '../services/access.service.js';
import { AppError, Errors } from '../utils/errors.js';
import { SUPPORT_SESSION_HEADER } from '../config/admin.js';

/**
 * Set on `req.tenant` by `tenantScope`. Repositories take this object (not a bare id), so data
 * access without a tenant check does not compile (F03 §5).
 */
export interface TenantContext {
  userId: string;
  merchantId: string;
  membershipId: string;
  isOwner: boolean;
  merchantStatus: MerchantAccess['merchantStatus'];
  access: MerchantAccess;
  /** Set when an admin works here in a support session (F21): only SUPPORT_SESSION_PERMISSIONS. */
  supportSessionId?: string;
}

/** A tenant context narrowed to one restaurant the user may access. */
export interface RestaurantTenantContext extends TenantContext {
  restaurantId: string;
  roles: TenantRole[];
}

const uuid = z.uuid();

/**
 * Loads the signed-in user's merchant access.
 * - With `param`: the restaurant in that path parameter must be one of theirs, otherwise 404 —
 *   never 403, so other restaurants' ids cannot be probed (F03 §6, §8).
 * - Without `param`: merchant-level routes (e.g. /merchant/me) for any active staff member.
 */
export function tenantScope(access: AccessService, opts: { param?: string } = {}): RequestHandler {
  return async (req, _res, next) => {
    if (!req.auth) return next(Errors.unauthorized());

    // An admin in a support session (F21): access to that one restaurant, limited permissions.
    const sessionId = req.get(SUPPORT_SESSION_HEADER);
    if (sessionId && req.auth.adminRole) {
      const { adminRole, mfa, userId } = req.auth;
      if (!mfa || !adminHasPermission(adminRole, 'admin.support.session')) {
        return next(
          new AppError('FORBIDDEN', 403, 'Admin permission required', {
            permission: 'admin.support.session',
          }),
        );
      }
      const param: unknown = opts.param ? req.params[opts.param] : undefined;
      if (typeof param !== 'string' || !uuid.safeParse(sessionId).success) {
        return next(
          new AppError('FORBIDDEN', 403, "Support sessions work on one restaurant's routes"),
        );
      }
      if (!uuid.safeParse(param).success) return next(Errors.notFound('Restaurant'));
      try {
        const support = await access.supportAccess(userId, sessionId, param);
        req.tenant = {
          userId,
          merchantId: support.access.merchantId,
          membershipId: '',
          isOwner: false,
          merchantStatus: support.access.merchantStatus,
          access: support.access,
          supportSessionId: support.sessionId,
          restaurantId: param,
          roles: [],
        } satisfies RestaurantTenantContext;
        return next();
      } catch (err) {
        return next(err);
      }
    }

    const raw: unknown = opts.param ? req.params[opts.param] : undefined;
    const restaurantId = typeof raw === 'string' ? raw : undefined;
    if (opts.param && (!restaurantId || !uuid.safeParse(restaurantId).success)) {
      return next(Errors.notFound('Restaurant'));
    }

    const acc = await access.get(req.auth.userId);
    if (!acc) {
      return next(
        opts.param ? Errors.notFound('Restaurant') : Errors.forbidden('Merchant staff only'),
      );
    }

    const base: TenantContext = {
      userId: acc.userId,
      merchantId: acc.merchantId,
      membershipId: acc.membershipId,
      isOwner: acc.isOwner,
      merchantStatus: acc.merchantStatus,
      access: acc,
    };

    if (restaurantId) {
      const restaurant = acc.restaurants.find((r) => r.id === restaurantId);
      if (!restaurant) return next(Errors.notFound('Restaurant'));
      req.tenant = { ...base, restaurantId, roles: restaurant.roles };
    } else {
      req.tenant = base;
    }
    next();
  };
}

function isRestaurantScoped(tenant: TenantContext): tenant is RestaurantTenantContext {
  return 'restaurantId' in tenant;
}

/** Restaurant ids in which the user holds `permission` (for merchant-level lists). */
export function restaurantIdsWith(tenant: TenantContext, permission: MerchantPermission): string[] {
  return tenant.access.restaurants
    .filter((r) => r.roles.some((role) => roleHasPermission(role, permission)))
    .map((r) => r.id);
}

export function hasPermission(tenant: TenantContext, permission: MerchantPermission): boolean {
  if (tenant.supportSessionId) return SUPPORT_SESSION_PERMISSIONS.has(permission);
  if (isRestaurantScoped(tenant)) {
    return tenant.roles.some((role) => roleHasPermission(role, permission));
  }
  // Merchant-level route: allowed if the permission is held in at least one restaurant;
  // the service then limits results with restaurantIdsWith().
  return tenant.isOwner || restaurantIdsWith(tenant, permission).length > 0;
}

/** Requires a named permission. Must run after `tenantScope`. */
export function authorize(permission: MerchantPermission): RequestHandler {
  return (req, _res, next) => {
    const tenant = req.tenant;
    if (!tenant) return next(new Error('authorize() used without tenantScope()'));
    if (!hasPermission(tenant, permission)) {
      return next(
        new AppError('FORBIDDEN', 403, 'Your role does not allow this action', { permission }),
      );
    }
    if (tenant.merchantStatus === 'suspended' && !ALLOWED_WHEN_SUSPENDED.has(permission)) {
      return next(
        new AppError('MERCHANT_SUSPENDED', 403, 'This merchant account is suspended', {
          permission,
        }),
      );
    }
    next();
  };
}

/** Platform admin routes: admin role + completed TOTP + the named permission. */
export function authorizeAdmin(permission: AdminPermission): RequestHandler {
  return (req, _res, next) => {
    if (!req.auth) return next(Errors.unauthorized());
    const { adminRole, mfa } = req.auth;
    if (!adminRole || !mfa || !adminHasPermission(adminRole, permission)) {
      return next(new AppError('FORBIDDEN', 403, 'Admin permission required', { permission }));
    }
    next();
  };
}

/** For handlers on restaurant-scoped routes. */
export function restaurantTenant(req: Request): RestaurantTenantContext {
  const tenant = req.tenant;
  if (!tenant || !isRestaurantScoped(tenant)) {
    throw new Error('Route is not restaurant-scoped (missing tenantScope({ param }))');
  }
  return tenant;
}

/** For handlers on merchant-level routes. */
export function merchantTenant(req: Request): TenantContext {
  if (!req.tenant) throw new Error('Route is missing tenantScope()');
  return req.tenant;
}

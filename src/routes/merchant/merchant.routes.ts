import { Router, type RequestHandler } from 'express';
import { requireAuth } from '../../middlewares/authenticate.js';
import { authorize, tenantScope } from '../../middlewares/tenant.js';
import type { AccessService } from '../../services/access.service.js';
import { AppError } from '../../utils/errors.js';
import {
  MERCHANT_ROUTES,
  RESTAURANT_PARAM,
  type MerchantRouteId,
  type MerchantRouteSpec,
} from './merchant-route-table.js';

/** Fails at startup if a table row breaks the scoping convention. */
export function assertRouteSpec(spec: MerchantRouteSpec) {
  const scoped = spec.path.startsWith(`/restaurants/:${RESTAURANT_PARAM}`);
  if (spec.scope === 'restaurant' && !scoped) {
    throw new Error(
      `Merchant route ${spec.id}: restaurant scope needs /restaurants/:${RESTAURANT_PARAM}`,
    );
  }
  if (spec.scope !== 'restaurant' && spec.path.includes(`:${RESTAURANT_PARAM}`)) {
    throw new Error(
      `Merchant route ${spec.id}: ${spec.scope} scope must not take :${RESTAURANT_PARAM}`,
    );
  }
  if (spec.scope === 'user' && spec.permission !== null) {
    throw new Error(`Merchant route ${spec.id}: user scope routes cannot require a permission`);
  }
}

/**
 * Kitchen screen logins (F19) stay on the kitchen display routes. Runs after tenantScope, so a
 * device still gets 404 for restaurants it does not belong to.
 */
export function denyDevices(access: AccessService): RequestHandler {
  return async (req, _res, next) => {
    try {
      const isDevice = req.tenant
        ? req.tenant.access.isDevice
        : req.auth
          ? ((await access.get(req.auth.userId))?.isDevice ?? false)
          : false;
      if (isDevice) {
        return next(
          new AppError(
            'DEVICE_NOT_ALLOWED',
            403,
            'Kitchen screens can only use the kitchen display',
          ),
        );
      }
      next();
    } catch (err) {
      next(err);
    }
  };
}

/**
 * /api/v1/merchant. Handlers are keyed by route id: a missing handler is a type error, and a
 * handler cannot be mounted without its tenantScope/authorize chain.
 */
export function merchantRoutes(
  access: AccessService,
  handlers: Record<MerchantRouteId, RequestHandler | RequestHandler[]>,
): Router {
  const router = Router();
  for (const spec of MERCHANT_ROUTES as readonly MerchantRouteSpec[]) {
    assertRouteSpec(spec);
    const chain: RequestHandler[] = [
      spec.scope === 'user'
        ? requireAuth // onboarding: signed-in users who are not merchant staff yet
        : tenantScope(access, spec.scope === 'restaurant' ? { param: RESTAURANT_PARAM } : {}),
    ];
    if (!spec.devices) chain.push(denyDevices(access));
    if (spec.permission) chain.push(authorize(spec.permission));
    const handler = handlers[spec.id as MerchantRouteId];
    router[spec.method](spec.path, ...chain, ...(Array.isArray(handler) ? handler : [handler]));
  }
  return router;
}

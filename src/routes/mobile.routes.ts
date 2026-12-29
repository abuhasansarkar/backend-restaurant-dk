import { gpsEnabled, expoEnabled } from '../config/mobile-features.js';
import type { AccessService } from '../services/access.service.js';
import { roleHasPermission } from '../config/permissions.js';
import { Router, type RequestHandler } from 'express';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { AppDeps } from '../app-deps.js';
import type { createAuthController } from '../controllers/auth.controller.js';
import type { OAuthController } from '../controllers/oauth.controller.js';
import { rateLimit } from '../middlewares/rateLimit.js';
import { appleNativeBody } from '../validators/auth.validators.js';
import { COOKIES } from '../utils/cookies.js';
import { Errors } from '../utils/errors.js';
import { validate } from '../middlewares/validate.js';
import { requireAuth } from '../middlewares/authenticate.js';
import {
  activeSession,
  deviceInput,
  exchangeInput,
  registerDevice,
} from '../services/native.service.js';
import { nativeDevices } from '../models/mobile.js';
import { deliveryAssignments as a } from '../models/delivery.js';
import { restaurantOrders as o, checkouts as c } from '../models/orders.js';
import { authRoutes } from './auth.routes.js';

export const mobileTransport: RequestHandler = (req, res, next) => {
  if (req.get('x-rdk-client') !== 'native') return next();
  if ([COOKIES.refresh, COOKIES.access, COOKIES.guest, COOKIES.cart].some((k) => req.cookies?.[k]))
    return next(Errors.forbidden('Mixed session transports'));
  res.locals.mobile = true;
  res.set('Cache-Control', 'private, no-store');
  const cart = req.get('x-cart-token'),
    guest = req.get('x-guest-token');
  if (cart) req.cookies[COOKIES.cart] = cart;
  if (guest) req.cookies[COOKIES.guest] = guest;
  next();
};
export const point = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  accuracy: z.number().min(0).max(150),
  at: z.iso.datetime(),
});
export function mobileRoutes(
  deps: AppDeps,
  auth: ReturnType<typeof createAuthController>,
  oauth: OAuthController,
  access: AccessService,
) {
  const router = Router();
  router.use(async (req, _res, next) => {
    const bearer = req.get('authorization')?.startsWith('Bearer ');
    if (
      req.auth?.managed &&
      (bearer || req.auth.native) &&
      !(await activeSession(deps.db, req.auth))
    )
      throw Errors.unauthorized();
    if (bearer && !req.auth) throw Errors.unauthorized();
    next();
  });
  router.use(
    '/mobile/auth',
    (req, res, next) => {
      if (
        !res.locals.mobile ||
        req.method !== 'POST' ||
        !['/login', '/refresh', '/logout', '/otp/verify', '/google/exchange', '/apple'].includes(
          req.path,
        )
      )
        return next(Errors.notFound());
      next();
    },
    (req, _res, next) => {
      if (req.path === '/refresh' || req.path === '/logout')
        z.object({ refreshToken: z.string().min(1).max(512) }).parse(req.body);
      next();
    },
    authRoutes(deps, auth),
  );
  router.post(
    '/mobile/auth/google/exchange',
    validate({ body: exchangeInput }),
    auth.exchangeGoogle(deps.redis),
  );
  router.post(
    '/mobile/auth/apple',
    rateLimit(deps.redis, {
      keyPrefix: 'auth:apple-native:ip',
      points: 20,
      durationSeconds: 15 * 60,
      failOpen: false,
    }),
    validate({ body: appleNativeBody }),
    auth.appleNative(oauth),
  );
  router.put(
    '/me/native-device',
    requireAuth,
    validate({ body: deviceInput }),
    async (req, res) => {
      if (!expoEnabled()) throw Errors.notFound('Native push');
      await registerDevice(deps.db, req.auth!, req.valid.body as z.infer<typeof deviceInput>);
      res.sendStatus(204);
    },
  );
  router.delete('/me/native-device', requireAuth, async (req, res) => {
    await deps.db.delete(nativeDevices).where(eq(nativeDevices.familyId, req.auth!.sessionId));
    res.sendStatus(204);
  });
  router.get(
    '/orders/:orderId/tracking',
    validate({ params: z.object({ orderId: z.uuid() }) }),
    async (req, res) => {
      res.set('Cache-Control', 'private, no-store');
      if (!gpsEnabled()) throw Errors.notFound('Delivery');
      const orderId = (req.valid.params as { orderId: string }).orderId;
      const [row] = await deps.db
        .select({
          id: a.id,
          restaurantId: o.restaurantId,
          customer: c.customerId,
          phone: c.contactPhone,
          eta: o.estimatedDeliveryAt,
        })
        .from(o)
        .innerJoin(c, eq(c.id, o.checkoutId))
        .innerJoin(a, eq(a.restaurantOrderId, o.id))
        .where(
          and(
            eq(o.id, orderId),
            inArray(o.status, ['picked_up', 'out_for_delivery']),
            inArray(a.status, ['picked_up', 'out_for_delivery']),
          ),
        )
        .limit(1);
      if (!row) throw Errors.notFound('Delivery');
      const owns = row.customer
        ? req.auth?.userId === row.customer
        : !!req.guest && req.guest.phone === row.phone;
      if (!owns) {
        const staff = req.auth ? await access.get(req.auth.userId) : null;
        if (
          !staff ||
          staff.isDevice ||
          staff.merchantStatus !== 'verified' ||
          !staff.restaurants.some(
            (r) =>
              r.id === row.restaurantId &&
              r.status !== 'suspended' &&
              r.roles.some((role) => roleHasPermission(role, 'delivery.manage')),
          )
        )
          throw Errors.notFound('Delivery');
      }
      const raw = await deps.redis.get('gps:' + row.id);
      const p = raw ? point.parse(JSON.parse(raw)) : null;
      const fresh = p && Date.now() - Date.parse(p.at) < 90000 ? p : null;
      let eta = row.eta;
      if (fresh) {
        const [r] = await deps.db
          .select({
            meters: sql<number>`ST_Distance(${o.addressPoint}, ST_SetSRID(ST_MakePoint(${fresh.lng},${fresh.lat}),4326)::geography)`,
          })
          .from(o)
          .where(eq(o.id, orderId));
        // Approximate travel at 15 km/h plus two minutes for handoff. No routing service.
        if (r?.meters != null)
          eta = new Date(Date.parse(fresh.at) + Math.ceil(r.meters / 250 + 2) * 60000);
      }
      res.json({ position: fresh, lastUpdate: p?.at ?? null, eta: eta?.toISOString() ?? null });
    },
  );
  return router;
}

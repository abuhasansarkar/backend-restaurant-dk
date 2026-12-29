import type { Request, RequestHandler } from 'express';
import { restaurantTenant } from '../middlewares/tenant.js';
import { auditContextFromRequest } from '../services/audit.service.js';
import type { CouponScope, CouponService } from '../services/coupon.service.js';
import type { CreateCouponBody, UpdateCouponBody } from '../validators/coupon.validators.js';
import { couponView } from '../views/coupon.view.js';

/** F27: a restaurant's coupons (owners and managers). */
export function createCouponController({ coupons }: { coupons: CouponService }) {
  const scopeOf = (req: Request): CouponScope => {
    const t = restaurantTenant(req);
    return { restaurantId: t.restaurantId, merchantId: t.merchantId };
  };
  const couponId = (req: Request) => (req.valid.params as { couponId: string }).couponId;
  const ctx = auditContextFromRequest;

  const list: RequestHandler = async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    res.json({ items: (await coupons.list(scopeOf(req))).map((c) => couponView(c)) });
  };

  const get: RequestHandler = async (req, res) => {
    const { coupon, timesUsed } = await coupons.get(scopeOf(req), couponId(req));
    res.set('Cache-Control', 'private, no-store');
    res.json({ ...couponView(coupon), timesUsed });
  };

  const create: RequestHandler = async (req, res) => {
    const c = await coupons.create(scopeOf(req), req.valid.body as CreateCouponBody, ctx(req));
    res.status(201).json(couponView(c));
  };

  const update: RequestHandler = async (req, res) => {
    const c = await coupons.update(
      scopeOf(req),
      couponId(req),
      req.valid.body as UpdateCouponBody,
      ctx(req),
    );
    res.json(couponView(c));
  };

  const setActive =
    (active: boolean): RequestHandler =>
    async (req, res) => {
      res.json(couponView(await coupons.setActive(scopeOf(req), couponId(req), active, ctx(req))));
    };

  const remove: RequestHandler = async (req, res) => {
    await coupons.delete(scopeOf(req), couponId(req), ctx(req));
    res.status(204).end();
  };

  return {
    list,
    get,
    create,
    update,
    activate: setActive(true),
    deactivate: setActive(false),
    remove,
  };
}

export type CouponController = ReturnType<typeof createCouponController>;

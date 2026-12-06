import type { Request, RequestHandler } from 'express';
import { restaurantTenant } from '../middlewares/tenant.js';
import { auditContextFromRequest } from '../services/audit.service.js';
import type { ZoneScope, ZoneService } from '../services/zone.service.js';
import { Errors } from '../utils/errors.js';
import type {
  CreateZoneBody,
  TestPointBody,
  UpdateZoneBody,
} from '../validators/zone.validators.js';
import { deliveryQuoteView, testPointView, zoneView } from '../views/zone.view.js';

/** Short shared cache for the public quote: zone changes show within a minute. */
const QUOTE_MAX_AGE_S = 60;

export function createZoneController({ zones }: { zones: ZoneService }) {
  const scopeOf = (req: Request): ZoneScope => {
    const t = restaurantTenant(req);
    return { restaurantId: t.restaurantId, merchantId: t.merchantId };
  };
  const zoneId = (req: Request) => (req.valid.params as { zoneId: string }).zoneId;
  const ctx = auditContextFromRequest;

  const list: RequestHandler = async (req, res) => {
    res.json({ items: (await zones.list(scopeOf(req))).map(zoneView) });
  };

  const create: RequestHandler = async (req, res) => {
    const zone = await zones.create(scopeOf(req), req.valid.body as CreateZoneBody, ctx(req));
    res.status(201).json(zoneView(zone));
  };

  const update: RequestHandler = async (req, res) => {
    const zone = await zones.update(
      scopeOf(req),
      zoneId(req),
      req.valid.body as UpdateZoneBody,
      ctx(req),
    );
    res.json(zoneView(zone));
  };

  const setActive =
    (active: boolean): RequestHandler =>
    async (req, res) => {
      res.json(zoneView(await zones.setActive(scopeOf(req), zoneId(req), active, ctx(req))));
    };

  const remove: RequestHandler = async (req, res) => {
    await zones.delete(scopeOf(req), zoneId(req), ctx(req));
    res.status(204).end();
  };

  const testPoint: RequestHandler = async (req, res) => {
    res.json(testPointView(await zones.testPoint(scopeOf(req), req.valid.body as TestPointBody)));
  };

  const publicQuote: RequestHandler = async (req, res) => {
    const { slug } = req.valid.params as { slug: string };
    const point = req.valid.query as { lat: number; lng: number };
    const result = await zones.quote(slug, point);
    if (!result) throw Errors.notFound('Restaurant');
    res.set('Cache-Control', `public, max-age=${QUOTE_MAX_AGE_S}`);
    res.json(deliveryQuoteView(result));
  };

  return {
    list,
    create,
    update,
    activate: setActive(true),
    deactivate: setActive(false),
    remove,
    testPoint,
    publicQuote,
  };
}

export type ZoneController = ReturnType<typeof createZoneController>;

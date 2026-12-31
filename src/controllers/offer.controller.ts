import type { Request, RequestHandler } from 'express';
import { restaurantTenant } from '../middlewares/tenant.js';
import { auditContextFromRequest } from '../services/audit.service.js';
import type { MenuScope } from '../services/menu.service.js';
import type { OfferService } from '../services/offer.service.js';
import type {
  CreateOfferBody,
  PreviewOfferBody,
  UpdateOfferBody,
} from '../validators/offer.validators.js';
import { offerPreviewView, offerView } from '../views/offer.view.js';

/** F42: a restaurant's timed offers (owners and managers). */
export function createOfferController({ offers }: { offers: OfferService }) {
  const scopeOf = (req: Request): MenuScope => {
    const t = restaurantTenant(req);
    return { restaurantId: t.restaurantId, merchantId: t.merchantId };
  };
  const offerId = (req: Request) => (req.valid.params as { offerId: string }).offerId;
  const ctx = auditContextFromRequest;

  const list: RequestHandler = async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const now = new Date();
    res.json({ items: (await offers.list(scopeOf(req), now)).map((o) => offerView(o, now)) });
  };

  const get: RequestHandler = async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    res.json(offerView(await offers.get(scopeOf(req), offerId(req))));
  };

  const preview: RequestHandler = async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const body = req.valid.body as PreviewOfferBody;
    res.json(offerPreviewView(await offers.preview(scopeOf(req), body)));
  };

  const create: RequestHandler = async (req, res) => {
    const o = await offers.create(scopeOf(req), req.valid.body as CreateOfferBody, ctx(req));
    res.status(201).json(offerView(o));
  };

  const update: RequestHandler = async (req, res) => {
    const body = req.valid.body as UpdateOfferBody;
    res.json(offerView(await offers.update(scopeOf(req), offerId(req), body, ctx(req))));
  };

  const setPaused =
    (paused: boolean): RequestHandler =>
    async (req, res) => {
      res.json(offerView(await offers.setPaused(scopeOf(req), offerId(req), paused, ctx(req))));
    };

  const remove: RequestHandler = async (req, res) => {
    await offers.delete(scopeOf(req), offerId(req), ctx(req));
    res.status(204).end();
  };

  return {
    list,
    get,
    preview,
    create,
    update,
    pause: setPaused(true),
    resume: setPaused(false),
    remove,
  };
}

export type OfferController = ReturnType<typeof createOfferController>;

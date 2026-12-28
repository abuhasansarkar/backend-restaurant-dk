import type { Request, RequestHandler } from 'express';
import { restaurantTenant } from '../middlewares/tenant.js';
import { auditContextFromRequest } from '../services/audit.service.js';
import type { ComboDetail, ComboService } from '../services/combo.service.js';
import type { MenuScope } from '../services/menu.service.js';
import type { CreateComboBody, UpdateComboBody } from '../validators/combo.validators.js';
import { comboView } from '../views/combo.view.js';
import type { PublicUrl } from '../views/media.view.js';

/** F28: a restaurant's combos / meal deals (menu.read / menu.write). */
export function createComboController({
  combos,
  publicUrl,
}: {
  combos: ComboService;
  publicUrl: PublicUrl;
}) {
  const view = (d: ComboDetail) => comboView(d, publicUrl);
  const scopeOf = (req: Request): MenuScope => {
    const t = restaurantTenant(req);
    return { restaurantId: t.restaurantId, merchantId: t.merchantId };
  };
  const comboId = (req: Request) => (req.valid.params as { comboId: string }).comboId;
  const ctx = auditContextFromRequest;

  const list: RequestHandler = async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    res.json({ items: (await combos.list(scopeOf(req))).map(view) });
  };

  const get: RequestHandler = async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    res.json(view(await combos.get(scopeOf(req), comboId(req))));
  };

  const create: RequestHandler = async (req, res) => {
    const d = await combos.create(scopeOf(req), req.valid.body as CreateComboBody, ctx(req));
    res.status(201).json(view(d));
  };

  const update: RequestHandler = async (req, res) => {
    const d = await combos.update(
      scopeOf(req),
      comboId(req),
      req.valid.body as UpdateComboBody,
      ctx(req),
    );
    res.json(view(d));
  };

  const availability: RequestHandler = async (req, res) => {
    const { isAvailable } = req.valid.body as { isAvailable: boolean };
    res.json(view(await combos.setAvailability(scopeOf(req), comboId(req), isAvailable, ctx(req))));
  };

  const remove: RequestHandler = async (req, res) => {
    await combos.delete(scopeOf(req), comboId(req), ctx(req));
    res.status(204).end();
  };

  return { list, get, create, update, availability, remove };
}

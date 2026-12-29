import type { Request, RequestHandler } from 'express';
import { restaurantTenant } from '../middlewares/tenant.js';
import { auditContextFromRequest } from '../services/audit.service.js';
import type { LoyaltyService } from '../services/loyalty.service.js';
import type { LoyaltyProgramBody } from '../validators/loyalty.validators.js';
import { merchantLoyaltyView, rewardsView } from '../views/loyalty.view.js';

/** F40: the stamp card, for the restaurant (owners and managers) and the customer. */
export function createLoyaltyController({ loyalty }: { loyalty: LoyaltyService }) {
  const scopeOf = (req: Request) => {
    const t = restaurantTenant(req);
    return { restaurantId: t.restaurantId, merchantId: t.merchantId };
  };
  const get: RequestHandler = async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    res.json(merchantLoyaltyView(await loyalty.get(scopeOf(req).restaurantId)));
  };
  const save: RequestHandler = async (req, res) => {
    res.json(
      merchantLoyaltyView(
        await loyalty.save(
          scopeOf(req),
          req.valid.body as LoyaltyProgramBody,
          auditContextFromRequest(req),
        ),
      ),
    );
  };
  /** GET /me/rewards */
  const mine: RequestHandler = async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    res.json(rewardsView(await loyalty.rewards(req.auth!.userId)));
  };
  return { get, save, mine };
}

export type LoyaltyController = ReturnType<typeof createLoyaltyController>;

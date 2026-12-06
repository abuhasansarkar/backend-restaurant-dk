import type { RequestHandler } from 'express';
import { merchantTenant } from '../middlewares/tenant.js';
import { merchantMeView } from '../views/merchant.view.js';

export function createMerchantController() {
  const me: RequestHandler = (req, res) => {
    res.json(merchantMeView(merchantTenant(req).access));
  };

  return { me };
}

export type MerchantController = ReturnType<typeof createMerchantController>;

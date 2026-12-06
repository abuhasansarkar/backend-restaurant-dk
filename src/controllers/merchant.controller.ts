import type { RequestHandler } from 'express';
import type { Db } from '../config/db.js';
import { merchantTenant, restaurantTenant } from '../middlewares/tenant.js';
import { restaurantsRepository } from '../repositories/restaurants.repository.js';
import { Errors } from '../utils/errors.js';
import { merchantMeView, restaurantView } from '../views/merchant.view.js';

export function createMerchantController({ db }: { db: Db }) {
  const me: RequestHandler = (req, res) => {
    res.json(merchantMeView(merchantTenant(req).access));
  };

  const getRestaurant: RequestHandler = async (req, res) => {
    const tenant = restaurantTenant(req);
    const restaurant = await restaurantsRepository.getForTenant(db, tenant);
    const access = tenant.access.restaurants.find((r) => r.id === tenant.restaurantId);
    if (!restaurant || !access) throw Errors.notFound('Restaurant');
    res.json(restaurantView(restaurant, access));
  };

  return { me, getRestaurant };
}

export type MerchantController = ReturnType<typeof createMerchantController>;

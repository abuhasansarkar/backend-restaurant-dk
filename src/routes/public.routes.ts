import { Router } from 'express';
import type { MenuController } from '../controllers/menu.controller.js';
import type { RestaurantController } from '../controllers/restaurant.controller.js';
import type { ZoneController } from '../controllers/zone.controller.js';
import { validate } from '../middlewares/validate.js';
import { slugParams } from '../validators/restaurant.validators.js';
import { deliveryQuoteQuery } from '../validators/zone.validators.js';

/** Public (no sign-in) customer-facing reads. Responses are short-lived cacheable. */
export function publicRoutes(
  restaurants: RestaurantController,
  menu: MenuController,
  zones: ZoneController,
): Router {
  const router = Router();
  router.get('/cuisines', restaurants.listCuisines);
  router.get('/allergens', menu.listAllergens);
  router.get('/restaurants/:slug', validate({ params: slugParams }), restaurants.publicBySlug);
  router.get('/restaurants/:slug/menu', validate({ params: slugParams }), menu.publicGet);
  router.get(
    '/restaurants/:slug/delivery',
    validate({ params: slugParams, query: deliveryQuoteQuery }),
    zones.publicQuote,
  );
  return router;
}

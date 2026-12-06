import { Router } from 'express';
import type { RestaurantController } from '../controllers/restaurant.controller.js';
import { validate } from '../middlewares/validate.js';
import { slugParams } from '../validators/restaurant.validators.js';

/** Public (no sign-in) customer-facing reads. Responses are short-lived cacheable. */
export function publicRoutes(restaurants: RestaurantController): Router {
  const router = Router();
  router.get('/cuisines', restaurants.listCuisines);
  router.get('/restaurants/:slug', validate({ params: slugParams }), restaurants.publicBySlug);
  return router;
}

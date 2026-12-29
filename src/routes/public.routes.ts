import { Router } from 'express';
import type { Redis } from 'ioredis';
import { DISCOVERY_RATE_LIMIT } from '../config/discovery.js';
import type { DiscoveryController } from '../controllers/discovery.controller.js';
import type { MenuController } from '../controllers/menu.controller.js';
import { rateLimit } from '../middlewares/rateLimit.js';
import type { RestaurantController } from '../controllers/restaurant.controller.js';
import type { ZoneController } from '../controllers/zone.controller.js';
import { validate } from '../middlewares/validate.js';
import { slugParams } from '../validators/restaurant.validators.js';
import {
  discoveryQuery,
  restaurantDetailQuery,
  searchQuery,
  publicMenuQuery,
} from '../validators/discovery.validators.js';
import { deliveryQuoteQuery } from '../validators/zone.validators.js';

/** Public (no sign-in) customer-facing reads. Responses are short-lived cacheable. */
export function publicRoutes(
  restaurants: RestaurantController,
  menu: MenuController,
  zones: ZoneController,
  discovery: DiscoveryController,
  redis: Redis,
): Router {
  const router = Router();
  // F11 §8: list and search are public and do real work per request.
  const discoveryLimit = rateLimit(redis, {
    keyPrefix: 'discovery',
    points: DISCOVERY_RATE_LIMIT.points,
    durationSeconds: DISCOVERY_RATE_LIMIT.durationSeconds,
  });
  router.get('/restaurants', discoveryLimit, validate({ query: discoveryQuery }), discovery.list);
  router.get('/search', discoveryLimit, validate({ query: searchQuery }), discovery.search);
  router.get('/cuisines', restaurants.listCuisines);
  router.get('/allergens', menu.listAllergens);
  router.get(
    '/restaurants/:slug',
    validate({ params: slugParams, query: restaurantDetailQuery }),
    restaurants.publicBySlug,
  );
  router.get(
    '/restaurants/:slug/menu',
    validate({ params: slugParams, query: publicMenuQuery }),
    menu.publicGet,
  );
  router.get(
    '/restaurants/:slug/delivery',
    validate({ params: slugParams, query: deliveryQuoteQuery }),
    zones.publicQuote,
  );
  return router;
}

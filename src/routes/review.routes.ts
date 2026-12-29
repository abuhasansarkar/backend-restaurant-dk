import { Router } from 'express';
import type { Redis } from 'ioredis';
import { REPORT_RATE_LIMIT } from '../config/reviews.js';
import type { ReviewController } from '../controllers/review.controller.js';
import { requireAuth } from '../middlewares/authenticate.js';
import { rateLimit } from '../middlewares/rateLimit.js';
import { validate } from '../middlewares/validate.js';
import { slugParams } from '../validators/restaurant.validators.js';
import {
  addFavoriteBody,
  createReviewBody,
  favoriteParams,
  orderParams,
  reportBody,
  reviewListQuery,
  reviewParams,
  updateReviewBody,
} from '../validators/review.validators.js';

/** Customer and public routes for reviews, favourites and re-order (F23). */
export function reviewRoutes(c: ReviewController, redis: Redis): Router {
  const router = Router();
  const reportLimit = rateLimit(redis, {
    keyPrefix: 'review:report',
    ...REPORT_RATE_LIMIT,
    key: (req) => req.auth?.userId ?? req.ip ?? 'unknown',
  });

  // Public: visible reviews and the rating (no customer ids, first name and initial only).
  router.get(
    '/restaurants/:slug/reviews',
    validate({ params: slugParams, query: reviewListQuery }),
    c.publicList,
  );

  // The order's customer, once, within 14 days of completion; editable for 48 h.
  router.post(
    '/orders/:orderId/review',
    requireAuth,
    validate({ params: orderParams, body: createReviewBody }),
    c.create,
  );
  router.patch(
    '/reviews/:id',
    requireAuth,
    validate({ params: reviewParams, body: updateReviewBody }),
    c.update,
  );
  router.post(
    '/reviews/:id/report',
    requireAuth,
    reportLimit,
    validate({ params: reviewParams, body: reportBody }),
    c.report,
  );
  router.get('/me/reviews', requireAuth, c.mine);

  router.get('/me/favorites', requireAuth, c.favorites);
  router.post('/me/favorites', requireAuth, validate({ body: addFavoriteBody }), c.addFavorite);
  router.delete(
    '/me/favorites/:restaurantId',
    requireAuth,
    validate({ params: favoriteParams }),
    c.removeFavorite,
  );

  router.post(
    '/orders/:orderId/reorder',
    requireAuth,
    validate({ params: orderParams }),
    c.reorder,
  );
  return router;
}

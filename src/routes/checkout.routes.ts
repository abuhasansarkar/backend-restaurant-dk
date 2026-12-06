import { Router, type RequestHandler } from 'express';
import type { CheckoutController } from '../controllers/checkout.controller.js';
import { requireAuth } from '../middlewares/authenticate.js';
import { validate } from '../middlewares/validate.js';
import {
  checkoutParams,
  checkoutQuoteBody,
  myOrdersQuery,
  placeCheckoutBody,
} from '../validators/checkout.validators.js';

/** Checkout (F13): /checkouts and /me/orders. */
export function checkoutRoutes(controller: CheckoutController, placeLimit: RequestHandler): Router {
  const router = Router();
  router.post('/checkouts/quote', validate({ body: checkoutQuoteBody }), controller.quote);
  router.post(
    '/checkouts',
    placeLimit,
    controller.requireKey,
    validate({ body: placeCheckoutBody }),
    controller.place,
  );
  router.get('/checkouts/:checkoutId', validate({ params: checkoutParams }), controller.get);
  router.get('/me/orders', requireAuth, validate({ query: myOrdersQuery }), controller.myOrders);
  return router;
}

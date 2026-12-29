import { Router, type RequestHandler } from 'express';
import type { CheckoutController } from '../controllers/checkout.controller.js';
import type { OrderController } from '../controllers/order.controller.js';
import { customerCancelBody, orderParams } from '../validators/order.validators.js';
import { requireAuth } from '../middlewares/authenticate.js';
import { validate } from '../middlewares/validate.js';
import {
  checkoutParams,
  checkoutQuoteBody,
  myOrdersQuery,
  placeCheckoutBody,
} from '../validators/checkout.validators.js';

/** Checkout (F13): /checkouts, /me/orders; customer cancellation (F14). */
export function checkoutRoutes(
  controller: CheckoutController,
  orders: OrderController,
  placeLimit: RequestHandler,
  /** SA03: refuses new checkouts during maintenance. */
  orderingOpen: RequestHandler,
): Router {
  const router = Router();
  router.post('/checkouts/quote', validate({ body: checkoutQuoteBody }), controller.quote);
  router.post(
    '/checkouts',
    orderingOpen,
    placeLimit,
    controller.requireKey,
    validate({ body: placeCheckoutBody }),
    controller.place,
  );
  router.get('/checkouts/recover', controller.requireKey, controller.recover);
  router.get('/checkouts/:checkoutId', validate({ params: checkoutParams }), controller.get);
  router.get('/me/orders', requireAuth, validate({ query: myOrdersQuery }), controller.myOrders);
  // F14: the customer or guest cancels before the restaurant accepts.
  router.post(
    '/orders/:orderId/cancel',
    validate({ params: orderParams, body: customerCancelBody }),
    orders.cancelByCustomer,
  );
  return router;
}

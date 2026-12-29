import { Router, type RequestHandler } from 'express';
import type { OrderMessageController } from '../controllers/order-message.controller.js';
import { validate } from '../middlewares/validate.js';
import { orderMessageBody } from '../validators/message.validators.js';
import { orderParams } from '../validators/order.validators.js';

/** F38: the customer's (or guest's) side of the order chat. */
export function orderMessageRoutes(c: OrderMessageController, limit: RequestHandler): Router {
  const router = Router();
  router.get('/orders/:orderId/messages', validate({ params: orderParams }), c.customerList);
  router.post(
    '/orders/:orderId/messages',
    limit,
    validate({ params: orderParams, body: orderMessageBody }),
    c.customerSend,
  );
  return router;
}

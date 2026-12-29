import { Router, type RequestHandler } from 'express';
import type { GroupOrderController } from '../controllers/group-order.controller.js';
import { validate } from '../middlewares/validate.js';
import {
  addCartItemBody,
  cartRestaurantParams,
  updateCartItemBody,
} from '../validators/cart.validators.js';
import * as gv from '../validators/group-order.validators.js';

/** F39: the host (their cart), and everyone with the link (no sign-in; an own key per person). */
export function groupOrderRoutes(c: GroupOrderController, joinLimit: RequestHandler): Router {
  const router = Router();
  const host = '/cart/restaurants/:restaurantId/group';
  router.post(host, validate({ params: cartRestaurantParams, body: gv.startGroupBody }), c.start);
  router.patch(
    host,
    validate({ params: cartRestaurantParams, body: gv.groupStatusBody }),
    c.setStatus,
  );
  router.delete(host, validate({ params: cartRestaurantParams }), c.end);
  router.delete(
    `${host}/participants/:participantId`,
    validate({ params: gv.groupHostParticipantParams }),
    c.removeParticipant,
  );

  router.get('/group-orders/:token', validate({ params: gv.groupTokenParams }), c.get);
  router.post(
    '/group-orders/:token/join',
    joinLimit,
    validate({ params: gv.groupTokenParams, body: gv.joinGroupBody }),
    c.join,
  );
  router.post(
    '/group-orders/:token/items',
    validate({ params: gv.groupTokenParams, body: addCartItemBody }),
    c.addItem,
  );
  router.patch(
    '/group-orders/:token/items/:lineId',
    validate({ params: gv.groupLineParams, body: updateCartItemBody }),
    c.updateItem,
  );
  router.delete(
    '/group-orders/:token/items/:lineId',
    validate({ params: gv.groupLineParams }),
    c.removeItem,
  );
  return router;
}

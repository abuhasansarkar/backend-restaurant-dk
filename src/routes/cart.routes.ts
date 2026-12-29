import { Router } from 'express';
import type { CartController } from '../controllers/cart.controller.js';
import { requireAuth } from '../middlewares/authenticate.js';
import { validate } from '../middlewares/validate.js';
import {
  addCartItemBody,
  cartAddressBody,
  cartLineParams,
  cartPrefsBody,
  cartRestaurantParams,
  slotsQuery,
  updateCartItemBody,
} from '../validators/cart.validators.js';

/** The caller's cart (signed in, or a guest with the cart cookie), mounted at /cart (F12). */
export function cartRoutes(controller: CartController): Router {
  const router = Router();
  router.get('/', controller.get);
  router.post('/items', validate({ body: addCartItemBody }), controller.addItem);
  router.patch(
    '/items/:lineId',
    validate({ params: cartLineParams, body: updateCartItemBody }),
    controller.updateItem,
  );
  router.delete('/items/:lineId', validate({ params: cartLineParams }), controller.removeItem);
  router.delete(
    '/restaurants/:restaurantId',
    validate({ params: cartRestaurantParams }),
    controller.removeRestaurant,
  );
  router.put(
    '/restaurants/:restaurantId/prefs',
    validate({ params: cartRestaurantParams, body: cartPrefsBody }),
    controller.setPrefs,
  );
  router.get(
    '/restaurants/:restaurantId/slots',
    validate({ params: cartRestaurantParams, query: slotsQuery }),
    controller.slots,
  );
  router.put('/address', validate({ body: cartAddressBody }), controller.setAddress);
  router.delete('/address', controller.clearAddress);
  router.post('/merge', requireAuth, controller.merge);
  return router;
}

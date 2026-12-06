import { Router } from 'express';
import type { Redis } from 'ioredis';
import { AUTOCOMPLETE_RATE_PER_MIN, LOOKUP_RATE_PER_MIN } from '../config/address.js';
import type { AddressController } from '../controllers/address.controller.js';
import { requireAuth } from '../middlewares/authenticate.js';
import { rateLimit } from '../middlewares/rateLimit.js';
import { validate } from '../middlewares/validate.js';
import {
  autocompleteQuery,
  createSavedAddressBody,
  postcodeParams,
  resolveParams,
  reverseQuery,
  savedAddressParams,
  updateSavedAddressBody,
} from '../validators/address.validators.js';

/** Public address lookups (F09): no sign-in, rate-limited per IP. */
export function addressRoutes(controller: AddressController, redis: Redis): Router {
  const router = Router();
  const perIp = (keyPrefix: string, points: number) =>
    rateLimit(redis, { keyPrefix, points, durationSeconds: 60 });
  router.get(
    '/addresses/autocomplete',
    perIp('addresses:autocomplete', AUTOCOMPLETE_RATE_PER_MIN),
    validate({ query: autocompleteQuery }),
    controller.autocomplete,
  );
  router.get(
    '/addresses/reverse',
    perIp('addresses:lookup', LOOKUP_RATE_PER_MIN),
    validate({ query: reverseQuery }),
    controller.reverse,
  );
  router.get(
    '/addresses/resolve/:providerId',
    perIp('addresses:lookup', LOOKUP_RATE_PER_MIN),
    validate({ params: resolveParams }),
    controller.resolve,
  );
  router.get('/postcodes/:code', validate({ params: postcodeParams }), controller.postcode);
  return router;
}

/** The signed-in user's saved addresses, mounted at /me/addresses. */
export function savedAddressRoutes(controller: AddressController): Router {
  const router = Router();
  router.use(requireAuth);
  router.get('/', controller.list);
  router.post('/', validate({ body: createSavedAddressBody }), controller.create);
  router.patch(
    '/:addressId',
    validate({ params: savedAddressParams, body: updateSavedAddressBody }),
    controller.update,
  );
  router.delete('/:addressId', validate({ params: savedAddressParams }), controller.remove);
  return router;
}

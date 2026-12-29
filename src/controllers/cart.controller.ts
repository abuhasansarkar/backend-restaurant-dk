import type { Request, RequestHandler, Response } from 'express';
import type { AuthConfig } from '../config/app-config.js';
import type { CartOwner, CartService, CartView } from '../services/cart.service.js';
import { clearCartCookie, COOKIES, setCartCookie } from '../utils/cookies.js';
import { Errors } from '../utils/errors.js';
import type {
  AddCartItemBody,
  CartAddressBody,
  CartPrefsBody,
  UpdateCartItemBody,
} from '../validators/cart.validators.js';
import { cartView } from '../views/cart.view.js';
import type { PublicUrl } from '../views/media.view.js';

/**
 * The cart is always resolved from the session (signed-in user) or the guest cookie, never from
 * an id in the URL (F12 §8).
 */
export function createCartController({
  carts,
  config,
  publicUrl,
}: {
  carts: CartService;
  config: AuthConfig;
  publicUrl: PublicUrl;
}) {
  const ownerOf = (req: Request): CartOwner =>
    req.auth
      ? { kind: 'customer', userId: req.auth.userId }
      : {
          kind: 'guest',
          token: (req.cookies as Record<string, string | undefined>)?.[COOKIES.cart],
        };
  const p = (req: Request) => req.valid.params as { lineId: string; restaurantId: string };

  const send = (res: Response, result: CartView & { newGuestToken?: string }, status = 200) => {
    if (result.newGuestToken) {
      if (res.locals.mobile) res.set('X-Cart-Token', result.newGuestToken);
      else setCartCookie(res, config, result.newGuestToken);
    }
    res.set('Cache-Control', 'private, no-store');
    res.status(status).json(cartView(result, publicUrl));
  };

  const get: RequestHandler = async (req, res) => send(res, await carts.get(ownerOf(req)));
  const addItem: RequestHandler = async (req, res) =>
    send(res, await carts.addItem(ownerOf(req), req.valid.body as AddCartItemBody), 201);
  const updateItem: RequestHandler = async (req, res) =>
    send(
      res,
      await carts.updateItem(ownerOf(req), p(req).lineId, req.valid.body as UpdateCartItemBody),
    );
  const removeItem: RequestHandler = async (req, res) =>
    send(res, await carts.removeItem(ownerOf(req), p(req).lineId));
  const removeRestaurant: RequestHandler = async (req, res) =>
    send(res, await carts.removeRestaurant(ownerOf(req), p(req).restaurantId));
  const setPrefs: RequestHandler = async (req, res) =>
    send(
      res,
      await carts.setPrefs(ownerOf(req), p(req).restaurantId, req.valid.body as CartPrefsBody),
    );
  const setAddress: RequestHandler = async (req, res) =>
    send(res, await carts.setAddress(ownerOf(req), req.valid.body as CartAddressBody));

  const clearAddress: RequestHandler = async (req, res) =>
    send(res, await carts.clearAddress(ownerOf(req)));

  const slots: RequestHandler = async (req, res) => {
    const { fulfilment } = req.valid.query as { fulfilment: 'delivery' | 'pickup' };
    const list = await carts.slots(ownerOf(req), p(req).restaurantId, fulfilment);
    res.set('Cache-Control', 'private, no-store');
    res.json({ items: list.map((d) => d.toISOString()) });
  };

  /** After sign-in: moves the guest cart (cookie) into the customer's cart. */
  const merge: RequestHandler = async (req, res) => {
    if (!req.auth) throw Errors.unauthorized();
    const token = (req.cookies as Record<string, string | undefined>)?.[COOKIES.cart];
    const result = await carts.merge(req.auth.userId, token);
    if (!res.locals.mobile) clearCartCookie(res, config);
    res.set('Cache-Control', 'private, no-store');
    res.json({ ...cartView(result, publicUrl), merge: result.merge });
  };

  return {
    ownerOf,
    send,
    get,
    addItem,
    updateItem,
    removeItem,
    removeRestaurant,
    setPrefs,
    setAddress,
    clearAddress,
    slots,
    merge,
  };
}

export type CartController = ReturnType<typeof createCartController>;

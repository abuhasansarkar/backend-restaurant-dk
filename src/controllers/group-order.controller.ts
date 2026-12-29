import type { Request, RequestHandler, Response } from 'express';
import { GROUP_KEY_HEADER } from '../config/group-orders.js';
import { cartLineInput, type CartOwner, type CartView } from '../services/cart.service.js';
import type { GroupOrderService, SharedGroup } from '../services/group-order.service.js';
import type { AddCartItemBody, UpdateCartItemBody } from '../validators/cart.validators.js';
import { sharedGroupView } from '../views/group-order.view.js';

/** F39: the host's side answers with their cart, the link's side with the shared list. */
export function createGroupOrderController({
  groups,
  ownerOf,
  sendCart,
}: {
  groups: GroupOrderService;
  ownerOf: (req: Request) => CartOwner;
  sendCart: (res: Response, view: CartView & { newGuestToken?: string }, status?: number) => void;
}) {
  const p = (req: Request) =>
    req.valid.params as {
      restaurantId: string;
      participantId: string;
      token: string;
      lineId: string;
    };
  const key = (req: Request) => req.get(GROUP_KEY_HEADER)?.slice(0, 100);
  const send = (res: Response, body: SharedGroup, extra: object = {}, status = 200) => {
    res.set('Cache-Control', 'private, no-store');
    res.status(status).json({ ...sharedGroupView(body), ...extra });
  };

  // ---------- host ----------
  const start: RequestHandler = async (req, res) => {
    const { hostName } = req.valid.body as { hostName: string };
    sendCart(res, await groups.start(ownerOf(req), p(req).restaurantId, hostName), 201);
  };
  const setStatus: RequestHandler = async (req, res) => {
    const { status } = req.valid.body as { status: 'open' | 'locked' };
    sendCart(res, await groups.setStatus(ownerOf(req), p(req).restaurantId, status));
  };
  const end: RequestHandler = async (req, res) =>
    sendCart(res, await groups.end(ownerOf(req), p(req).restaurantId));
  const removeParticipant: RequestHandler = async (req, res) =>
    sendCart(
      res,
      await groups.removeParticipant(ownerOf(req), p(req).restaurantId, p(req).participantId),
    );

  // ---------- link ----------
  const get: RequestHandler = async (req, res) =>
    send(res, await groups.get(p(req).token, key(req)));
  const join: RequestHandler = async (req, res) => {
    const { name } = req.valid.body as { name: string };
    const joined = await groups.join(p(req).token, name);
    send(res, joined.shared, { key: joined.key }, 201);
  };
  const addItem: RequestHandler = async (req, res) =>
    send(
      res,
      await groups.addItem(
        p(req).token,
        key(req),
        cartLineInput(req.valid.body as AddCartItemBody),
      ),
      {},
      201,
    );
  const updateItem: RequestHandler = async (req, res) =>
    send(
      res,
      await groups.updateItem(
        p(req).token,
        key(req),
        p(req).lineId,
        req.valid.body as UpdateCartItemBody,
      ),
    );
  const removeItem: RequestHandler = async (req, res) =>
    send(res, await groups.removeItem(p(req).token, key(req), p(req).lineId));

  return {
    start,
    setStatus,
    end,
    removeParticipant,
    get,
    join,
    addItem,
    updateItem,
    removeItem,
  };
}

export type GroupOrderController = ReturnType<typeof createGroupOrderController>;

import type { Request, RequestHandler, Response } from 'express';
import type { KitchenService, KitchenTicket } from '../services/kitchen.service.js';
import type { AcceptOrderBody } from '../validators/order.validators.js';
import type { KitchenStatusBody } from '../validators/kitchen.validators.js';
import { kitchenTicketView } from '../views/kitchen.view.js';
import { staffContext } from './order.controller.js';

export function createKitchenController({ kitchen }: { kitchen: KitchenService }) {
  const p = (req: Request) =>
    req.valid.params as { restaurantId: string; orderId: string; itemId: string };
  const send = (res: Response, t: KitchenTicket) => {
    res.set('Cache-Control', 'private, no-store');
    res.json(kitchenTicketView(t));
  };

  return {
    /** The queue, plus the server's clock so screens with a wrong clock still colour correctly. */
    queue: (async (req, res) => {
      const tickets = await kitchen.queue(p(req).restaurantId);
      res.set('Cache-Control', 'private, no-store');
      res.json({ serverTime: new Date().toISOString(), tickets: tickets.map(kitchenTicketView) });
    }) satisfies RequestHandler,

    ticket: (async (req, res) => {
      send(res, await kitchen.ticket(p(req).restaurantId, p(req).orderId));
    }) satisfies RequestHandler,

    accept: (async (req, res) => {
      send(
        res,
        await kitchen.accept(staffContext(req), p(req).orderId, req.valid.body as AcceptOrderBody),
      );
    }) satisfies RequestHandler,

    status: (async (req, res) => {
      send(
        res,
        await kitchen.setStatus(
          staffContext(req),
          p(req).orderId,
          req.valid.body as KitchenStatusBody,
        ),
      );
    }) satisfies RequestHandler,

    itemDone: (async (req, res) => {
      send(res, await kitchen.itemDone(staffContext(req), p(req).orderId, p(req).itemId));
    }) satisfies RequestHandler,

    itemUndone: (async (req, res) => {
      send(res, await kitchen.itemUndone(staffContext(req), p(req).orderId, p(req).itemId));
    }) satisfies RequestHandler,

    acknowledge: (async (req, res) => {
      send(res, await kitchen.acknowledge(staffContext(req), p(req).orderId));
    }) satisfies RequestHandler,
  };
}

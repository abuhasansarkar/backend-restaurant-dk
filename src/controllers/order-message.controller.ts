import type { Request, RequestHandler, Response } from 'express';
import { restaurantTenant } from '../middlewares/tenant.js';
import type { Conversation, OrderMessageService } from '../services/order-message.service.js';
import type { OrderMessageBody } from '../validators/message.validators.js';
import { conversationView } from '../views/order-message.view.js';
import { actorOf } from './checkout.controller.js';

/** F38: the order chat, from the customer's side and the restaurant's. */
export function createOrderMessageController({ messages }: { messages: OrderMessageService }) {
  const orderId = (req: Request) => (req.valid.params as { orderId: string }).orderId;
  const text = (req: Request) => (req.valid.body as OrderMessageBody).text;
  const send = (res: Response, c: Conversation, status = 200) => {
    res.set('Cache-Control', 'private, no-store');
    res.status(status).json(conversationView(c));
  };

  const customerList: RequestHandler = async (req, res) =>
    send(res, await messages.listForCustomer(actorOf(req), orderId(req)));
  const customerSend: RequestHandler = async (req, res) =>
    send(res, await messages.sendAsCustomer(actorOf(req), orderId(req), text(req)), 201);
  const staffList: RequestHandler = async (req, res) =>
    send(res, await messages.listForStaff(restaurantTenant(req).restaurantId, orderId(req)));
  const staffSend: RequestHandler = async (req, res) => {
    const t = restaurantTenant(req);
    send(res, await messages.sendAsStaff(t.restaurantId, t.userId, orderId(req), text(req)), 201);
  };
  return { customerList, customerSend, staffList, staffSend };
}

export type OrderMessageController = ReturnType<typeof createOrderMessageController>;

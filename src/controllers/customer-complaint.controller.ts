import type { Request, RequestHandler, Response } from 'express';
import { auditContextFromRequest } from '../services/audit.service.js';
import { customerComplaintView, type ComplaintService } from '../services/complaint.service.js';
import type { CustomerComplaintBody } from '../validators/complaint.validators.js';
import { actorOf } from './checkout.controller.js';

/** C11: "Rapportér et problem" from the order page (customers and guests of the checkout). */
export function createCustomerComplaintController({
  complaints,
}: {
  complaints: ComplaintService;
}) {
  const orderId = (req: Request) => (req.valid.params as { orderId: string }).orderId;
  const send = (res: Response, value: unknown, status = 200) => {
    res.set('Cache-Control', 'private, no-store');
    res.status(status).json(value);
  };

  const list: RequestHandler = async (req, res) => {
    const rows = await complaints.customerList(actorOf(req), orderId(req));
    send(res, { items: rows.map(customerComplaintView) });
  };

  const create: RequestHandler = async (req, res) => {
    const row = await complaints.customerReport(
      actorOf(req),
      orderId(req),
      req.valid.body as CustomerComplaintBody,
      auditContextFromRequest(req),
    );
    send(res, customerComplaintView(row), 201);
  };

  return { list, create };
}

export type CustomerComplaintController = ReturnType<typeof createCustomerComplaintController>;

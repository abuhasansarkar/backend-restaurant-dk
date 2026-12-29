import type { Request, RequestHandler, Response } from 'express';
import { auditContextFromRequest } from '../services/audit.service.js';
import { customerComplaintView, type ComplaintService } from '../services/complaint.service.js';
import type {
  ComplaintPhotoBody,
  CustomerComplaintBody,
} from '../validators/complaint.validators.js';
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
    const photos = await complaints.photosOf(rows.map((r) => r.id));
    send(res, {
      items: rows.map((r) =>
        customerComplaintView(r, photos.filter((p) => p.complaintId === r.id).length),
      ),
    });
  };

  const create: RequestHandler = async (req, res) => {
    const body = req.valid.body as CustomerComplaintBody;
    const row = await complaints.customerReport(
      actorOf(req),
      orderId(req),
      body,
      auditContextFromRequest(req),
    );
    send(res, customerComplaintView(row, new Set(body.photoIds ?? []).size), 201);
  };

  const presignPhoto: RequestHandler = async (req, res) =>
    send(
      res,
      await complaints.presignPhoto(
        actorOf(req),
        orderId(req),
        req.valid.body as ComplaintPhotoBody,
      ),
      201,
    );

  const completePhoto: RequestHandler = async (req, res) =>
    send(
      res,
      await complaints.completePhoto(
        actorOf(req),
        orderId(req),
        (req.valid.params as { photoId: string }).photoId,
      ),
    );

  return { list, create, presignPhoto, completePhoto };
}

export type CustomerComplaintController = ReturnType<typeof createCustomerComplaintController>;

import { Router, type Request } from 'express';
import type { Redis } from 'ioredis';
import { CUSTOMER_COMPLAINT_RATE_LIMIT } from '../config/admin.js';
import type { CustomerComplaintController } from '../controllers/customer-complaint.controller.js';
import { rateLimit } from '../middlewares/rateLimit.js';
import { validate } from '../middlewares/validate.js';
import {
  complaintPhotoBody,
  complaintPhotoParams,
  customerComplaintBody,
  customerComplaintParams,
} from '../validators/complaint.validators.js';

/** C11: customer problem reports about an order (signed-in customer or the checkout's guest). */
export function complaintRoutes(c: CustomerComplaintController, redis: Redis): Router {
  const router = Router();
  const key = (req: Request) =>
    req.auth ? `u:${req.auth.userId}` : req.guest ? `p:${req.guest.phone}` : (req.ip ?? 'unknown');
  const reportLimit = rateLimit(redis, {
    keyPrefix: 'complaint:customer',
    ...CUSTOMER_COMPLAINT_RATE_LIMIT,
    key,
  });
  const photoLimit = rateLimit(redis, {
    keyPrefix: 'complaint:photo',
    points: 15,
    durationSeconds: 3600,
    key,
  });
  router.get('/orders/:orderId/complaints', validate({ params: customerComplaintParams }), c.list);
  router.post(
    '/orders/:orderId/complaints',
    reportLimit,
    validate({ params: customerComplaintParams, body: customerComplaintBody }),
    c.create,
  );
  // F32: photos are uploaded first, then named in the report.
  router.post(
    '/orders/:orderId/complaints/photos',
    photoLimit,
    validate({ params: customerComplaintParams, body: complaintPhotoBody }),
    c.presignPhoto,
  );
  router.post(
    '/orders/:orderId/complaints/photos/:photoId/complete',
    validate({ params: complaintPhotoParams }),
    c.completePhoto,
  );
  return router;
}

import { z } from 'zod';
import { COMPLAINT_MESSAGE_MAX, CUSTOMER_COMPLAINT_MESSAGE_MIN } from '../config/admin.js';
import { COMPLAINT_PHOTOS_MAX, UPLOAD_CONTENT_TYPES } from '../config/media.js';
import { COMPLAINT_CATEGORIES } from '../models/admin.js';

/** C11: a customer or guest reports a problem with one of their orders. */
export const customerComplaintParams = z.object({ orderId: z.uuid() });

export const customerComplaintBody = z
  .object({
    category: z.enum(COMPLAINT_CATEGORIES),
    message: z.string().trim().min(CUSTOMER_COMPLAINT_MESSAGE_MIN).max(COMPLAINT_MESSAGE_MAX),
    /** F32: photos uploaded for this order (…/complaints/photos). */
    photoIds: z.array(z.uuid()).max(COMPLAINT_PHOTOS_MAX).optional(),
  })
  .strict();

export const complaintPhotoBody = z
  .object({
    contentType: z.enum(UPLOAD_CONTENT_TYPES),
    /** Declared size in bytes; the storage policy enforces the real limit. */
    size: z.number().int().min(1),
  })
  .strict();
export const complaintPhotoParams = customerComplaintParams.extend({ photoId: z.uuid() });

export type ComplaintPhotoBody = z.infer<typeof complaintPhotoBody>;
export type CustomerComplaintBody = z.infer<typeof customerComplaintBody>;

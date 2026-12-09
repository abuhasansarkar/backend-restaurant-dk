import { z } from 'zod';
import { COMPLAINT_MESSAGE_MAX, CUSTOMER_COMPLAINT_MESSAGE_MIN } from '../config/admin.js';
import { COMPLAINT_CATEGORIES } from '../models/admin.js';

/** C11: a customer or guest reports a problem with one of their orders. */
export const customerComplaintParams = z.object({ orderId: z.uuid() });

export const customerComplaintBody = z
  .object({
    category: z.enum(COMPLAINT_CATEGORIES),
    message: z.string().trim().min(CUSTOMER_COMPLAINT_MESSAGE_MIN).max(COMPLAINT_MESSAGE_MAX),
  })
  .strict();

export type CustomerComplaintBody = z.infer<typeof customerComplaintBody>;

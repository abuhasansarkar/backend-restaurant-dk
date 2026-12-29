import { z } from 'zod';
import { ADMIN_REFUND_REASON_MIN } from '../config/online-payments.js';
import { MAX_AMOUNT_ORE, REFUND_REASON_MAX } from '../config/payments.js';

/** Online payments (F25). */

export const paymentWebhookParams = z.object({ provider: z.string().regex(/^[a-z0-9_-]{1,40}$/) });

/** Support refunds an online-paid order (the restaurant uses its own refund endpoint). */
export const adminRefundBody = z
  .object({
    amountOre: z.number().int().min(1).max(MAX_AMOUNT_ORE),
    reason: z.string().trim().min(ADMIN_REFUND_REASON_MIN).max(REFUND_REASON_MAX),
  })
  .strict();
export type AdminRefundBody = z.infer<typeof adminRefundBody>;

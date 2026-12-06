import { z } from 'zod';
import {
  ORDER_NOTE_MAX,
  PREP_MINUTES,
  REJECT_REASONS,
  RESTAURANT_CANCEL_REASONS,
} from '../config/orders.js';
import { STAFF_STATUS_TARGETS } from '../services/order-state.js';

const version = z.number().int().min(1);
const note = z
  .string()
  .trim()
  .max(ORDER_NOTE_MAX)
  .nullable()
  .optional()
  .transform((v) => (v ? v : null));

export const merchantOrderParams = z.object({ restaurantId: z.uuid(), orderId: z.uuid() });
export const orderParams = z.object({ orderId: z.uuid() });
export const restaurantOrdersParams = z.object({ restaurantId: z.uuid() });

export const merchantOrdersQuery = z
  .object({
    /** active: in progress now · scheduled: waiting for their time · completed: finished. */
    status: z.enum(['active', 'scheduled', 'completed']).default('active'),
    from: z.coerce.date().optional(),
    to: z.coerce.date().optional(),
    /** Opaque cursor from `nextCursor` (completed only). */
    cursor: z
      .string()
      .max(200)
      .optional()
      .transform((v, ctx) => {
        if (!v) return undefined;
        try {
          const c = JSON.parse(Buffer.from(v, 'base64url').toString('utf8')) as {
            t?: unknown;
            i?: unknown;
          };
          if (
            typeof c.t !== 'string' ||
            Number.isNaN(Date.parse(c.t)) ||
            !z.uuid().safeParse(c.i).success
          ) {
            throw new Error('bad');
          }
          return { createdAt: new Date(c.t), id: c.i as string };
        } catch {
          ctx.addIssue({ code: 'custom', message: 'invalid cursor' });
          return z.NEVER;
        }
      }),
  })
  .refine((q) => !q.from || !q.to || q.from <= q.to, { message: 'from must be before to' });
export type MerchantOrdersQuery = z.infer<typeof merchantOrdersQuery>;

export const acceptOrderBody = z
  .object({
    prepMinutes: z.number().int().min(PREP_MINUTES.min).max(PREP_MINUTES.max),
    version,
  })
  .strict();
export type AcceptOrderBody = z.infer<typeof acceptOrderBody>;

export const rejectOrderBody = z.object({ reason: z.enum(REJECT_REASONS), note, version }).strict();
export type RejectOrderBody = z.infer<typeof rejectOrderBody>;

export const orderStatusBody = z
  .object({
    to: z.enum(STAFF_STATUS_TARGETS),
    version,
    /** Required for cancelled_by_restaurant. */
    reason: z.enum(RESTAURANT_CANCEL_REASONS).optional(),
    note,
  })
  .strict()
  .refine((b) => b.to !== 'cancelled_by_restaurant' || b.reason, {
    message: 'a reason is required to cancel',
    path: ['reason'],
  });
export type OrderStatusBody = z.infer<typeof orderStatusBody>;

/** Customers and guests: before the restaurant accepts. `version` is optional (latest state). */
export const customerCancelBody = z.object({ version: version.optional() }).strict();
export type CustomerCancelBody = z.infer<typeof customerCancelBody>;

export const adminCancelBody = z
  .object({ reason: z.string().trim().min(3).max(200), note })
  .strict();
export type AdminCancelBody = z.infer<typeof adminCancelBody>;

export const encodeOrderCursor = (createdAt: Date, id: string) =>
  Buffer.from(JSON.stringify({ t: createdAt.toISOString(), i: id })).toString('base64url');

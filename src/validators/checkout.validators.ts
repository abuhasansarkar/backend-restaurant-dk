import { LOCALES } from '../models/users.js';
import { z } from 'zod';
import { GROUP_NOTE_MAX, SCHEDULE_DAYS_AHEAD, SLOT_MINUTES } from '../config/cart.js';
import { FULFILMENTS } from '../models/cart.js';
import { PAYMENT_METHODS } from '../models/orders.js';

const scheduledFor = z.coerce
  .date()
  .nullable()
  .optional()
  .refine((d) => !d || d.getTime() % (SLOT_MINUTES * 60_000) === 0, {
    message: `must be on a ${SLOT_MINUTES}-minute boundary`,
  })
  .refine((d) => !d || d.getTime() <= Date.now() + (SCHEDULE_DAYS_AHEAD + 1) * 24 * 3600_000, {
    message: `at most ${SCHEDULE_DAYS_AHEAD} days ahead`,
  });

const groupBase = {
  restaurantId: z.uuid(),
  fulfilment: z.enum(FULFILMENTS),
  /** null or omitted = as soon as possible. */
  scheduledFor,
};

const uniqueRestaurants = <T extends { restaurantId: string }>(groups: T[]) =>
  new Set(groups.map((g) => g.restaurantId)).size === groups.length;

export const checkoutQuoteBody = z
  .object({
    /** A saved address (signed in); omitted = the cart's address. */
    addressId: z.uuid().optional(),
    groups: z
      .array(z.object(groupBase).strict())
      .min(1)
      .max(10)
      .refine(uniqueRestaurants, 'a restaurant appears twice'),
  })
  .strict();
export type CheckoutQuoteBody = z.infer<typeof checkoutQuoteBody>;

/** MVP: pay the restaurant on delivery or at pickup (F17); online payment is F25. */
const MVP_METHODS = ['pay_on_delivery', 'pay_at_pickup'] as const;

export const placeCheckoutBody = z
  .object({
    /** Guests must give a name; signed-in customers may override the account name. */
    contact: z
      .object({ name: z.string().trim().min(1).max(100) })
      .strict()
      .optional(),
    addressId: z.uuid().optional(),
    /** Language of the messages about this order (guests; customers use their account's). */
    locale: z.enum(LOCALES).optional(),
    groups: z
      .array(
        z
          .object({
            ...groupBase,
            paymentMethod: z.enum(PAYMENT_METHODS),
            note: z
              .string()
              .trim()
              .max(GROUP_NOTE_MAX)
              .nullable()
              .optional()
              .transform((v) => (v ? v : null)),
            /** The total the customer saw; a different server total → 409 PRICE_CHANGED. */
            expectedTotalOre: z.number().int().min(0).optional(),
          })
          .strict()
          .refine((g) => (MVP_METHODS as readonly string[]).includes(g.paymentMethod), {
            message: 'online payment is not available yet',
            path: ['paymentMethod'],
          })
          .refine(
            (g) =>
              g.paymentMethod ===
                (g.fulfilment === 'delivery' ? 'pay_on_delivery' : 'pay_at_pickup') ||
              !(MVP_METHODS as readonly string[]).includes(g.paymentMethod),
            {
              message: 'pay_on_delivery goes with delivery, pay_at_pickup with pickup',
              path: ['paymentMethod'],
            },
          ),
      )
      .min(1)
      .max(10)
      .refine(uniqueRestaurants, 'a restaurant appears twice'),
  })
  .strict();
export type PlaceCheckoutBody = z.infer<typeof placeCheckoutBody>;

export const checkoutParams = z.object({ checkoutId: z.uuid() });

export const myOrdersQuery = z.object({
  /** Opaque cursor from `nextCursor`. */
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
        if (typeof c.t !== 'string' || typeof c.i !== 'string' || Number.isNaN(Date.parse(c.t)))
          throw new Error('bad');
        if (!z.uuid().safeParse(c.i).success) throw new Error('bad');
        return { createdAt: new Date(c.t), id: c.i };
      } catch {
        ctx.addIssue({ code: 'custom', message: 'invalid cursor' });
        return z.NEVER;
      }
    }),
});
export type MyOrdersQuery = z.infer<typeof myOrdersQuery>;

export const encodeOrdersCursor = (createdAt: Date, id: string) =>
  Buffer.from(JSON.stringify({ t: createdAt.toISOString(), i: id })).toString('base64url');

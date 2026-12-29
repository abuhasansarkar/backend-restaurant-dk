import { LOCALES } from '../models/users.js';
import { z } from 'zod';
import { GROUP_NOTE_MAX, SCHEDULE_DAYS_AHEAD, SLOT_MINUTES } from '../config/cart.js';
import { FULFILMENTS } from '../models/cart.js';
import { COD_PAYMENT_METHODS, isOnlineMethod, PAYMENT_METHODS } from '../models/orders.js';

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
  /** F27: a discount code of this restaurant (any case). Unknown codes → COUPON_NOT_FOUND. */
  couponCode: z.string().trim().min(1).max(40).optional(),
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

/**
 * Pay the restaurant on delivery or at pickup (F17), or online by card or MobilePay (F25: only
 * where the platform and the restaurant's payment account allow it; checked when placing).
 */
const COD_METHODS: readonly string[] = COD_PAYMENT_METHODS;

export const placeCheckoutBody = z
  .object({
    /** Guests must give a name; signed-in customers may override the account name. */
    contact: z
      .object({ name: z.string().trim().min(1).max(100) })
      .strict()
      .optional(),
    addressId: z.uuid().optional(),
    /** F37: "I am old enough" — required when an item has an age limit. */
    ageConfirmed: z.boolean().optional(),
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
          .refine(
            (g) =>
              g.paymentMethod ===
                (g.fulfilment === 'delivery' ? 'pay_on_delivery' : 'pay_at_pickup') ||
              !COD_METHODS.includes(g.paymentMethod),
            {
              message: 'pay_on_delivery goes with delivery, pay_at_pickup with pickup',
              path: ['paymentMethod'],
            },
          ),
      )
      .min(1)
      .max(10)
      .refine(uniqueRestaurants, 'a restaurant appears twice')
      // One hosted payment page per checkout: one online method for all its online orders.
      .refine(
        (groups) => new Set(groups.map((g) => g.paymentMethod).filter(isOnlineMethod)).size <= 1,
        'use the same online payment method for every restaurant',
      ),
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

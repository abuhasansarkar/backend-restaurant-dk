import { z } from 'zod';
import {
  CART_QTY,
  GROUP_NOTE_MAX,
  LINE_NOTE_MAX,
  SCHEDULE_DAYS_AHEAD,
  SLOT_MINUTES,
} from '../config/cart.js';
import { COMBO_SLOT_SELECT_MAX, COMBO_SLOTS } from '../config/combos.js';
import { FULFILMENTS } from '../models/cart.js';
import { doorField, floorField } from './address.validators.js';

const qty = z.number().int().min(CART_QTY.min).max(CART_QTY.max);
/** Empty notes are no notes (and do not split otherwise identical lines). */
const note = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullable()
    .transform((v) => (v ? v : null));

export const cartLineParams = z.object({ lineId: z.uuid() });
export const cartRestaurantParams = z.object({ restaurantId: z.uuid() });

/** F28: one part picked for a combo slot. */
const comboPick = z
  .object({
    slotId: z.uuid(),
    choiceId: z.uuid(),
    qty: z.number().int().min(1).max(COMBO_SLOT_SELECT_MAX).default(1),
  })
  .strict();

/** An item (with variant and options), or a combo (F28) with the parts picked per slot. */
export const addCartItemBody = z
  .object({
    itemId: z.uuid().optional(),
    /** Omitted: the item's default variant. */
    variantId: z.uuid().nullable().optional(),
    optionIds: z
      .array(z.uuid())
      .max(50)
      .refine((a) => new Set(a).size === a.length, 'duplicate option')
      .default([]),
    comboId: z.uuid().optional(),
    choices: z
      .array(comboPick)
      .max(COMBO_SLOTS.max * COMBO_SLOT_SELECT_MAX)
      .refine(
        (a) => new Set(a.map((p) => `${p.slotId}:${p.choiceId}`)).size === a.length,
        'pick a choice once and set its qty',
      )
      .optional(),
    qty: qty.default(1),
    note: note(LINE_NOTE_MAX).optional(),
  })
  .strict()
  .superRefine((b, ctx) => {
    if ((b.itemId === undefined) === (b.comboId === undefined)) {
      ctx.addIssue({ code: 'custom', path: ['itemId'], message: 'give itemId or comboId' });
    }
    if (b.comboId !== undefined) {
      if (!b.choices) ctx.addIssue({ code: 'custom', path: ['choices'], message: 'required' });
      if (b.variantId !== undefined || b.optionIds.length > 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['optionIds'],
          message: 'a combo has no variant or options',
        });
      }
    } else if (b.choices !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['choices'], message: 'only for combos' });
    }
  });
export type AddCartItemBody = z.infer<typeof addCartItemBody>;

export const updateCartItemBody = z
  .object({ qty, note: note(LINE_NOTE_MAX) })
  .partial()
  .strict()
  .refine((b) => Object.keys(b).length > 0, 'nothing to update');
export type UpdateCartItemBody = z.infer<typeof updateCartItemBody>;

export const cartPrefsBody = z
  .object({
    fulfilment: z.enum(FULFILMENTS),
    /** null or omitted = as soon as possible. A 15-minute slot within the next 7 days. */
    scheduledFor: z.coerce
      .date()
      .nullable()
      .optional()
      .refine((d) => !d || d.getTime() % (SLOT_MINUTES * 60_000) === 0, {
        message: `must be on a ${SLOT_MINUTES}-minute boundary`,
      })
      .refine((d) => !d || d.getTime() <= Date.now() + (SCHEDULE_DAYS_AHEAD + 1) * 24 * 3600_000, {
        message: `at most ${SCHEDULE_DAYS_AHEAD} days ahead`,
      }),
    note: note(GROUP_NOTE_MAX).optional(),
  })
  .strict();
export type CartPrefsBody = z.infer<typeof cartPrefsBody>;

export const cartAddressBody = z.union([
  z.object({ addressId: z.uuid() }).strict(),
  z
    .object({
      providerId: z.string().trim().min(1).max(100),
      floor: floorField,
      door: doorField,
    })
    .strict(),
]);
export type CartAddressBody = z.infer<typeof cartAddressBody>;

export const slotsQuery = z.object({ fulfilment: z.enum(FULFILMENTS) });

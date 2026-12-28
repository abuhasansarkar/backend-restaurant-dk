import { z } from 'zod';
import { COMBO_CHOICES_PER_SLOT, COMBO_SLOT_SELECT_MAX, COMBO_SLOTS } from '../config/combos.js';
import { MAX_PRICE_ORE } from '../config/menu.js';

const name = z.string().trim().min(1).max(120);
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullable()
    .transform((v) => (v ? v : null));
const ore = z.number().int().min(0).max(MAX_PRICE_ORE);

const choice = z
  .object({
    itemId: z.uuid(),
    /** Only this size of the item; omitted = the item's default variant. */
    variantId: z.uuid().nullable().optional(),
    /** Added to the combo price per pick (e.g. +15 kr for a large pizza). */
    supplementOre: ore.default(0),
  })
  .strict();

const slot = z
  .object({
    nameDa: name,
    nameEn: optionalText(120).optional(),
    minSelect: z.number().int().min(1).max(COMBO_SLOT_SELECT_MAX).default(1),
    maxSelect: z.number().int().min(1).max(COMBO_SLOT_SELECT_MAX).default(1),
    allowRepeat: z.boolean().default(false),
    choices: z.array(choice).min(COMBO_CHOICES_PER_SLOT.min).max(COMBO_CHOICES_PER_SLOT.max),
  })
  .strict()
  .refine((s) => s.minSelect <= s.maxSelect, {
    path: ['maxSelect'],
    message: 'must be at least minSelect',
  })
  .refine(
    (s) =>
      new Set(s.choices.map((c) => `${c.itemId}:${c.variantId ?? ''}`)).size === s.choices.length,
    { path: ['choices'], message: 'the same item (and variant) twice' },
  );

const slots = z.array(slot).min(COMBO_SLOTS.min).max(COMBO_SLOTS.max);

const fields = {
  nameDa: name,
  nameEn: optionalText(120).optional(),
  descriptionDa: optionalText(1000).optional(),
  descriptionEn: optionalText(1000).optional(),
  /** The bundle price (øre incl. VAT); supplements are added per pick. */
  priceOre: ore,
  /** Where the menu shows it; null = the "Menuer" group. */
  categoryId: z.uuid().nullable().optional(),
  isAvailable: z.boolean().optional(),
  sort: z.number().int().min(0).max(100_000).optional(),
  /** A ready upload with purpose `combo`; null removes the photo. */
  imageMediaId: z.uuid().nullable().optional(),
};

export const createComboBody = z.object({ ...fields, slots }).strict();
export type CreateComboBody = z.infer<typeof createComboBody>;

/** Partial; `slots` replaces the whole slot set (new ids); `version` guards against overwriting. */
export const updateComboBody = z
  .object({
    version: z.number().int().min(1),
    nameDa: fields.nameDa.optional(),
    nameEn: fields.nameEn,
    descriptionDa: fields.descriptionDa,
    descriptionEn: fields.descriptionEn,
    priceOre: fields.priceOre.optional(),
    categoryId: fields.categoryId,
    isAvailable: fields.isAvailable,
    sort: fields.sort,
    imageMediaId: fields.imageMediaId,
    slots: slots.optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 1, 'nothing to update');
export type UpdateComboBody = z.infer<typeof updateComboBody>;

export const comboAvailabilityBody = z.object({ isAvailable: z.boolean() }).strict();

export const comboParams = z.object({ comboId: z.uuid() });

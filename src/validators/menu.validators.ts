import { z } from 'zod';
import {
  ALLERGEN_CODES,
  ALLERGEN_LEVELS,
  DIETARY_LABELS,
  MAX_PRICE_ORE,
  MENU_LIMITS,
} from '../config/menu.js';

const name = z.string().trim().min(1).max(120);
const optionalName = name.nullable().optional();
const description = z
  .string()
  .trim()
  .max(500)
  .nullable()
  .transform((v) => (v === '' ? null : v));
const price = z.number().int().min(0).max(MAX_PRICE_ORE);
const hm = z.string().regex(/^(([01]\d|2[0-3]):[0-5]\d|24:00)$/, 'must be HH:mm');
const uniqueIds = (max: number) =>
  z
    .array(z.uuid())
    .max(max)
    .refine((a) => new Set(a).size === a.length, 'duplicate id');

// ---------- params ----------
export const categoryParams = z.object({ categoryId: z.uuid() });
export const itemParams = z.object({ itemId: z.uuid() });
export const variantParams = z.object({ itemId: z.uuid(), variantId: z.uuid() });
export const groupParams = z.object({ groupId: z.uuid() });
export const optionParams = z.object({ groupId: z.uuid(), optionId: z.uuid() });
export const optionOnlyParams = z.object({ optionId: z.uuid() });

// ---------- categories ----------
const window = z
  .object({ from: hm, until: hm })
  .refine((w) => w.from !== w.until, 'from and until must differ')
  .nullable();

export const createCategoryBody = z.object({
  nameDa: name,
  nameEn: optionalName,
  descriptionDa: description.optional(),
  descriptionEn: description.optional(),
  /** Daily window in Copenhagen time, e.g. lunch 11:00–15:00 or late night 22:00–03:00. */
  availableWindow: window.optional(),
});
export const updateCategoryBody = createCategoryBody
  .partial()
  .strict()
  .refine((b) => Object.keys(b).length > 0, 'nothing to update');

export const orderBody = z.object({ ids: uniqueIds(MENU_LIMITS.itemsPerRestaurant).min(1) });

// ---------- allergens ----------
export const allergensBody = z
  .object({
    items: z
      .array(z.object({ code: z.enum(ALLERGEN_CODES), level: z.enum(ALLERGEN_LEVELS) }))
      .max(ALLERGEN_CODES.length)
      .refine((a) => new Set(a.map((i) => i.code)).size === a.length, 'duplicate allergen'),
    /** ⚖️ Required to declare an empty list: the item contains none of the 14 allergens. */
    confirmedNone: z.boolean().optional(),
  })
  .strict();

// ---------- items ----------
const variantInput = z.object({
  nameDa: name,
  nameEn: optionalName,
  priceOre: price,
  isDefault: z.boolean().optional(),
});

const itemFields = {
  categoryId: z.uuid(),
  sku: z.string().trim().min(1).max(64).nullable().optional(),
  nameDa: name,
  nameEn: optionalName,
  descriptionDa: description.optional(),
  descriptionEn: description.optional(),
  basePriceOre: price,
  vatRateBp: z.number().int().min(0).max(2500).optional(),
  dietaryFlags: z
    .array(z.enum(DIETARY_LABELS))
    .max(DIETARY_LABELS.length)
    .refine((a) => new Set(a).size === a.length, 'duplicate label')
    .refine((a) => a.filter((l) => l.startsWith('spicy_')).length <= 1, 'one spice level')
    .optional(),
  deliveryAllowed: z.boolean().optional(),
  pickupAllowed: z.boolean().optional(),
  /** F37: the buyer's minimum age (Danish law: alcohol 16 up to 6 %, else 18; tobacco 18). */
  minAge: z
    .union([z.literal(16), z.literal(18)])
    .nullable()
    .optional(),
  /** A ready upload (purpose menu_item) of this restaurant; null removes the photo. */
  imageMediaId: z.uuid().nullable().optional(),
};

export const createItemBody = z
  .object({
    ...itemFields,
    variants: z.array(variantInput).max(MENU_LIMITS.variantsPerItem).optional(),
    modifierGroupIds: uniqueIds(MENU_LIMITS.groupsPerItem).optional(),
    allergens: allergensBody.optional(),
  })
  .strict()
  .refine((b) => b.deliveryAllowed !== false || b.pickupAllowed !== false, {
    message: 'allow delivery or pickup',
  });

export const updateItemBody = z
  .object(itemFields)
  .partial()
  .strict()
  .refine((b) => Object.keys(b).length > 0, 'nothing to update');

export const createVariantBody = variantInput.strict();
export const updateVariantBody = variantInput
  .partial()
  .strict()
  .refine((b) => Object.keys(b).length > 0, 'nothing to update');

export const itemGroupsBody = z.object({ groupIds: uniqueIds(MENU_LIMITS.groupsPerItem) });

export const availabilityBody = z
  .object({
    isAvailable: z.boolean().optional(),
    /** "today" = until 04:00 Copenhagen time tomorrow; null clears. */
    soldOutUntil: z
      .union([z.literal('today'), z.iso.datetime({ offset: true }), z.null()])
      .optional(),
  })
  .strict()
  .refine((b) => Object.keys(b).length > 0, 'nothing to update');

export const optionAvailabilityBody = z.object({ isAvailable: z.boolean() }).strict();

// ---------- modifier groups ----------
const optionInput = z.object({
  nameDa: name,
  nameEn: optionalName,
  priceDeltaOre: z.number().int().min(-MAX_PRICE_ORE).max(MAX_PRICE_ORE).optional(),
});

const groupFields = {
  code: z
    .string()
    .trim()
    .regex(/^[a-z0-9_-]{1,40}$/, 'lowercase letters, digits, _ and -')
    .nullable()
    .optional(),
  nameDa: name,
  nameEn: optionalName,
  minSelect: z.number().int().min(0).max(MENU_LIMITS.optionsPerGroup),
  maxSelect: z.number().int().min(1).max(MENU_LIMITS.optionsPerGroup),
};

export const createGroupBody = z
  .object({
    ...groupFields,
    options: z.array(optionInput).min(1).max(MENU_LIMITS.optionsPerGroup),
  })
  .strict();

export const updateGroupBody = z
  .object(groupFields)
  .partial()
  .strict()
  .refine((b) => Object.keys(b).length > 0, 'nothing to update');

export const createOptionBody = optionInput.strict();
export const updateOptionBody = optionInput
  .partial()
  .strict()
  .refine((b) => Object.keys(b).length > 0, 'nothing to update');

// ---------- import ----------
export const importQuery = z.object({
  dryRun: z.stringbool().default(true),
  /** replace: items with a SKU that are missing from the file are deleted. */
  mode: z.enum(['merge', 'replace']).default('merge'),
});

export type CreateCategoryBody = z.infer<typeof createCategoryBody>;
export type UpdateCategoryBody = z.infer<typeof updateCategoryBody>;
export type AllergensBody = z.infer<typeof allergensBody>;
export type CreateItemBody = z.infer<typeof createItemBody>;
export type UpdateItemBody = z.infer<typeof updateItemBody>;
export type CreateVariantBody = z.infer<typeof createVariantBody>;
export type UpdateVariantBody = z.infer<typeof updateVariantBody>;
export type AvailabilityBody = z.infer<typeof availabilityBody>;
export type CreateGroupBody = z.infer<typeof createGroupBody>;
export type UpdateGroupBody = z.infer<typeof updateGroupBody>;
export type CreateOptionBody = z.infer<typeof createOptionBody>;
export type UpdateOptionBody = z.infer<typeof updateOptionBody>;
export type ImportQuery = z.infer<typeof importQuery>;

import { z } from 'zod';
import type { MerchantRouteId } from '../../routes/merchant/merchant-route-table.js';
import * as cv from '../../validators/combo.validators.js';
import { problemResponse, registry } from '../registry.js';
import { ImageSchema } from './restaurant.docs.js';
import { json, restaurantParams, route, tenantErrors } from './merchant.docs.js';

// ---------- Schemas (F28) ----------

const name = { nameDa: z.string(), nameEn: z.string().nullable() };
const variant = z.object({ id: z.uuid(), ...name }).nullable();

/** A combo's parts on a cart, quote or order line (`combo` is null on item lines). */
export const ComboLineSchema = registry.register(
  'ComboLine',
  z
    .object({
      id: z.uuid().openapi({ description: 'The combo' }),
      priceOre: z.number().int().nullable().openapi({ description: 'The bundle price' }),
      components: z.array(
        z.object({
          slotId: z.uuid(),
          slotNameDa: z.string().nullable(),
          slotNameEn: z.string().nullable(),
          choiceId: z.uuid(),
          itemId: z.uuid().nullable(),
          nameDa: z.string().nullable(),
          nameEn: z.string().nullable(),
          variant,
          qty: z.number().int(),
          supplementOre: z.number().int().nullable(),
        }),
      ),
    })
    .openapi({
      description:
        'F28: the parts picked per slot. On a cart line that cannot be ordered, only the stored picks are shown (names null).',
    }),
);

const AllergenOut = z.object({
  code: z.string(),
  level: z.enum(['contains', 'may_contain']),
  nameDa: z.string(),
  nameEn: z.string(),
});

/** A combo on the public menu (F28). */
export const PublicComboSchema = registry.register(
  'PublicCombo',
  z.object({
    id: z.uuid(),
    categoryId: z.uuid().nullable().openapi({ description: 'null = show it under "Menuer"' }),
    ...name,
    descriptionDa: z.string().nullable(),
    descriptionEn: z.string().nullable(),
    priceOre: z.number().int(),
    fromPriceOre: z.number().int().openapi({
      description:
        'The price with the cheapest picks: price + the lowest supplements each slot needs',
    }),
    image: ImageSchema.openapi({ description: 'The combo’s own photo, if it has one' }),
    slots: z.array(
      z.object({
        id: z.uuid(),
        ...name,
        minSelect: z.number().int(),
        maxSelect: z.number().int(),
        allowRepeat: z.boolean(),
        choices: z.array(
          z.object({
            id: z.uuid(),
            itemId: z.uuid(),
            ...name,
            variant,
            supplementOre: z.number().int(),
          }),
        ),
      }),
    ),
    allergens: z.array(AllergenOut).openapi({
      description:
        'Union over every part that can be chosen ("can contain, depending on your choices"). The cart and order show the exact set.',
    }),
    allergensDependOnChoices: z.boolean(),
    minAge: z
      .number()
      .int()
      .nullable()
      .openapi({ description: 'F37: strictest age over every part that can be chosen' }),
    dietaryFlags: z
      .array(z.string())
      .openapi({ description: 'Labels every possible part carries' }),
  }),
);

const ComboSchema = registry.register(
  'Combo',
  z.object({
    id: z.uuid(),
    categoryId: z.uuid().nullable(),
    ...name,
    descriptionDa: z.string().nullable(),
    descriptionEn: z.string().nullable(),
    priceOre: z.number().int(),
    isAvailable: z.boolean(),
    sort: z.number().int(),
    version: z.number().int().openapi({ description: 'Send it back with PATCH' }),
    image: ImageSchema,
    slots: z.array(
      z.object({
        id: z.uuid(),
        ...name,
        minSelect: z.number().int(),
        maxSelect: z.number().int(),
        allowRepeat: z.boolean(),
        choices: z.array(
          z.object({
            id: z.uuid(),
            itemId: z.uuid(),
            variantId: z.uuid().nullable(),
            supplementOre: z.number().int(),
            item: z
              .object({
                id: z.uuid(),
                ...name,
                deleted: z.boolean(),
                declared: z.boolean().openapi({
                  description:
                    'Allergens declared; an undeclared part keeps the combo off the menu',
                }),
              })
              .nullable(),
            variant,
          }),
        ),
      }),
    ),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  }),
);

const comboParams = restaurantParams.extend({ comboId: z.uuid() });
const about =
  'Combos / meal deals (F28): a fixed price for a bundle whose parts the customer picks from slots ' +
  '(plain menu items of this restaurant, optionally one variant, no options). Price = combo price + ' +
  'the picked parts’ supplements. Allergens are derived from the parts. Changes are audited and ' +
  'refresh the public menu. Read: menu.read; change: menu.write.';

const doc = (
  id: MerchantRouteId,
  summary: string,
  request: Record<string, unknown>,
  responses: Record<number, unknown>,
) =>
  registry.registerPath({
    ...route(id),
    summary,
    description: about,
    request,
    responses: { ...responses, ...tenantErrors, 404: problemResponse('NOT_FOUND') },
  } as Parameters<typeof registry.registerPath>[0]);

doc(
  'combo.list',
  'The restaurant’s combos',
  { params: restaurantParams },
  { 200: { description: 'Combos', ...json(z.object({ items: z.array(ComboSchema) })) } },
);
doc(
  'combo.create',
  'Create a combo with its slots and choices',
  { params: restaurantParams, body: json(cv.createComboBody) },
  {
    201: { description: 'Created', ...json(ComboSchema) },
    400: problemResponse('VALIDATION_FAILED, COMBO_INVALID'),
    409: problemResponse('COMBO_LIMIT'),
  },
);
doc(
  'combo.get',
  'A combo',
  { params: comboParams },
  { 200: { description: 'Combo', ...json(ComboSchema) } },
);
doc(
  'combo.update',
  'Change a combo (`slots` replaces the whole slot set; placed orders keep theirs)',
  { params: comboParams, body: json(cv.updateComboBody) },
  {
    200: { description: 'Updated', ...json(ComboSchema) },
    400: problemResponse('VALIDATION_FAILED, COMBO_INVALID'),
    409: problemResponse('VERSION_CONFLICT'),
  },
);
doc(
  'combo.availability',
  'Switch a combo on or off',
  { params: comboParams, body: json(cv.comboAvailabilityBody) },
  { 200: { description: 'Combo', ...json(ComboSchema) } },
);
doc(
  'combo.delete',
  'Delete a combo (soft: placed orders keep it; carts flag the line)',
  { params: comboParams },
  { 204: { description: 'Deleted' } },
);

import { PublicComboSchema } from './combo.docs.js';
import { z } from 'zod';
import { ALLERGEN_CODES, ALLERGEN_LEVELS, DIETARY_LABELS } from '../../config/menu.js';
import type { MerchantRouteId } from '../../routes/merchant/merchant-route-table.js';
import * as mv from '../../validators/menu.validators.js';
import { problemResponse, registry } from '../registry.js';
import { json, restaurantParams, route, tenantErrors } from './merchant.docs.js';
import { ImageSchema } from './restaurant.docs.js';

// ---------- Schemas (F08) ----------

const window = z.object({ from: z.string(), until: z.string() }).nullable();
const minAge = z
  .union([z.literal(16), z.literal(18)])
  .nullable()
  .openapi({
    description: 'F37: the lowest age this may be sold to (alcohol, tobacco); null = everyone',
  });

const CategorySchema = registry.register(
  'MenuCategory',
  z.object({
    id: z.uuid(),
    nameDa: z.string(),
    nameEn: z.string().nullable(),
    descriptionDa: z.string().nullable(),
    descriptionEn: z.string().nullable(),
    sort: z.number().int(),
    availableWindow: window.openapi({
      description: 'Daily window, Copenhagen time; may cross midnight',
    }),
  }),
);

const VariantSchema = registry.register(
  'MenuVariant',
  z.object({
    id: z.uuid(),
    nameDa: z.string(),
    nameEn: z.string().nullable(),
    priceOre: z.number().int(),
    isDefault: z.boolean(),
    sort: z.number().int(),
  }),
);

const OptionSchema = registry.register(
  'ModifierOption',
  z.object({
    id: z.uuid(),
    nameDa: z.string(),
    nameEn: z.string().nullable(),
    priceDeltaOre: z.number().int(),
    isAvailable: z.boolean(),
    sort: z.number().int(),
  }),
);

const groupBase = {
  id: z.uuid(),
  code: z.string().nullable(),
  nameDa: z.string(),
  nameEn: z.string().nullable(),
  minSelect: z.number().int(),
  maxSelect: z.number().int(),
  required: z.boolean(),
  sort: z.number().int(),
  affectedItemCount: z
    .number()
    .int()
    .openapi({ description: 'Items using this group: a change applies to all of them' }),
};
const GroupSchema = registry.register(
  'ModifierGroup',
  z.object({ ...groupBase, options: z.array(OptionSchema) }),
);
const GroupUpdatedSchema = z.object(groupBase);

const AllergenEntry = z.object({ code: z.enum(ALLERGEN_CODES), level: z.enum(ALLERGEN_LEVELS) });

const EditorItemSchema = registry.register(
  'MenuEditorItem',
  z.object({
    id: z.uuid(),
    categoryId: z.uuid(),
    sku: z.string().nullable(),
    nameDa: z.string(),
    nameEn: z.string().nullable(),
    descriptionDa: z.string().nullable(),
    descriptionEn: z.string().nullable(),
    basePriceOre: z.number().int(),
    priceOre: z.number().int().openapi({ description: 'Default variant price, else base price' }),
    vatRateBp: z.number().int(),
    isAvailable: z.boolean(),
    soldOutUntil: z.string().nullable(),
    dietaryFlags: z.array(z.enum(DIETARY_LABELS)),
    deliveryAllowed: z.boolean(),
    pickupAllowed: z.boolean(),
    minAge,
    allergensDeclared: z.boolean(),
    allergens: z.array(AllergenEntry),
    variants: z.array(VariantSchema),
    modifierGroupIds: z.array(z.uuid()),
    image: ImageSchema,
    sort: z.number().int(),
    visibleToCustomers: z.boolean(),
    issues: z.array(z.string()).openapi({
      description: 'ALLERGENS_NOT_DECLARED, UNAVAILABLE, SOLD_OUT: why customers do not see it',
    }),
  }),
);

const MerchantMenuSchema = registry.register(
  'MerchantMenu',
  z.object({
    categories: z.array(CategorySchema.extend({ items: z.array(EditorItemSchema) })),
    modifierGroups: z.array(GroupSchema),
  }),
);

const PublicOfferSchema = z.object({
  id: z.uuid(),
  nameDa: z.string(),
  nameEn: z.string().nullable(),
  endsAt: z.iso.datetime().openapi({ description: 'When the offer price ends (today’s hours)' }),
});
const beforePriceOre = z.number().int().optional().openapi({
  description:
    '⚖️ F42: the price that may be struck through (the lowest of the 30 days before the offer). Absent: show no before price and no percentage.',
});

const PublicMenuSchema = registry.register(
  'PublicMenu',
  z.object({
    categories: z.array(
      z.object({
        id: z.uuid(),
        nameDa: z.string(),
        nameEn: z.string().nullable(),
        descriptionDa: z.string().nullable(),
        descriptionEn: z.string().nullable(),
        availableWindow: window,
        items: z.array(
          z.object({
            id: z.uuid(),
            nameDa: z.string(),
            nameEn: z.string().nullable(),
            descriptionDa: z.string().nullable(),
            descriptionEn: z.string().nullable(),
            priceOre: z.number().int().openapi({
              description: 'What it costs now: the offer price while an offer runs (F42)',
            }),
            beforePriceOre,
            offer: PublicOfferSchema.optional().openapi({
              description: 'F42: running now on the item, or on one of its sizes',
            }),
            upcomingOffer: PublicOfferSchema.extend({
              startsAt: z.iso.datetime(),
              priceOre: z.number().int(),
            })
              .optional()
              .openapi({ description: 'F42: starts later today' }),
            dietaryFlags: z.array(z.string()),
            allergens: z.array(AllergenEntry.extend({ nameDa: z.string(), nameEn: z.string() })),
            image: ImageSchema,
            deliveryAllowed: z.boolean(),
            pickupAllowed: z.boolean(),
            minAge,
            variants: z.array(VariantSchema.omit({ sort: true }).extend({ beforePriceOre })),
            modifierGroups: z.array(
              z.object({
                id: z.uuid(),
                nameDa: z.string(),
                nameEn: z.string().nullable(),
                minSelect: z.number().int(),
                maxSelect: z.number().int(),
                options: z.array(OptionSchema.omit({ isAvailable: true, sort: true })),
              }),
            ),
            fromPriceOre: z.number().int().optional().openapi({
              description:
                'Only on filtered menus (F26): lowest variant price, or the base price without variants. Modifier prices never count.',
            }),
          }),
        ),
      }),
    ),
    combos: z.array(PublicComboSchema).optional().openapi({
      description:
        'F28 (absent when there are none): combos whose every slot can be filled right now (sold-out or out-of-window parts are left out). Filters apply: a combo passes only if every possible part passes; the price range uses `fromPriceOre`.',
    }),
    popular: z.array(z.uuid()).optional().openapi({
      description:
        'Absent without sales data: ids of the items included in the most orders over the last 30 days (at least 3 orders each, at most 6), most ordered first. Only items currently on the returned menu.',
    }),
    nextPriceChangeAt: z.iso.datetime().optional().openapi({
      description:
        'F42: when an offer starts or ends next. Fetch the menu again then. Absent when no offer is running or coming.',
    }),
    notice: z.object({ da: z.string(), en: z.string() }).optional().openapi({
      description:
        'Only when `dietary` or `excludeAllergens` is used: the filters rely on the restaurant’s own declarations and are not a medical guarantee.',
    }),
  }),
);

/** F26 query, with descriptions (the validator is `publicMenuQuery`). */
const csv = (desc: string, example: string) =>
  z.string().optional().openapi({ description: desc, example });
const PublicMenuQueryDoc = z.object({
  q: z.string().min(2).max(60).optional().openapi({
    description:
      'Text in the item name or description (Danish or English), case-insensitive; æ, ø and å match their capitals ("aa" is not "å").',
    example: 'pizza',
  }),
  dietary: csv(
    `Comma-separated, **all** must apply (AND): ${DIETARY_LABELS.join(', ')}.`,
    'vegetarian',
  ),
  excludeAllergens: csv(
    `Comma-separated EU allergen codes (${ALLERGEN_CODES.join(', ')}). An item is left out when it \`contains\` **or** \`may_contain\` any of them. Unknown codes → 400. Based on the restaurant’s own declarations: not a medical guarantee.`,
    'gluten,milk',
  ),
  minPriceOre: z.number().int().min(0).optional().openapi({
    description:
      'Lowest `fromPriceOre` (øre incl. VAT; lowest variant or base price, no modifiers).',
  }),
  maxPriceOre: z.number().int().min(0).optional().openapi({
    description: 'Highest `fromPriceOre`; must not be below `minPriceOre`.',
  }),
});

const ImportSummarySchema = registry.register(
  'MenuImportResult',
  z.object({
    importId: z.uuid(),
    dryRun: z.boolean(),
    mode: z.enum(['merge', 'replace']),
    categories: z.object({ created: z.number(), updated: z.number() }),
    modifierGroups: z.object({ created: z.number(), updated: z.number() }),
    items: z.object({
      created: z.number(),
      updated: z.number(),
      unchanged: z.number(),
      deleted: z.number(),
    }),
    undeclaredAllergens: z
      .number()
      .openapi({ description: 'Items without an allergen declaration (stay hidden)' }),
  }),
);

// ---------- Paths ----------

const notFound = { 404: problemResponse('NOT_FOUND') };
const p = (extra: z.ZodRawShape = {}) => restaurantParams.extend(extra);
const cat = { categoryId: z.uuid() };
const itm = { itemId: z.uuid() };
const grp = { groupId: z.uuid() };

function path(
  id: MerchantRouteId,
  summary: string,
  request: Record<string, unknown>,
  ok: Record<number, unknown>,
  errors: Record<number, unknown> = {},
  description?: string,
) {
  registry.registerPath({
    ...route(id),
    summary,
    ...(description ? { description } : {}),
    request,
    responses: { ...ok, ...errors, ...notFound, ...tenantErrors },
  } as Parameters<typeof registry.registerPath>[0]);
}

const noContent = { 204: { description: 'Done' } };
const itemOk = { 200: { description: 'Item', ...json(EditorItemSchema) } };

path(
  'menu.get',
  'The full editable menu (incl. unavailable and undeclared items)',
  { params: p() },
  { 200: { description: 'Menu', ...json(MerchantMenuSchema) } },
);
path(
  'menu.category.create',
  'Create a category',
  { params: p(), body: json(mv.createCategoryBody) },
  { 201: { description: 'Created', ...json(CategorySchema) } },
  { 409: problemResponse('LIMIT_REACHED') },
);
path(
  'menu.category.order',
  'Order the categories (every id exactly once)',
  { params: p(), body: json(mv.orderBody) },
  noContent,
  { 400: problemResponse('ORDER_MISMATCH') },
);
path(
  'menu.category.update',
  'Update a category',
  { params: p(cat), body: json(mv.updateCategoryBody) },
  { 200: { description: 'Updated', ...json(CategorySchema) } },
);
path('menu.category.delete', 'Delete an empty category', { params: p(cat) }, noContent, {
  409: problemResponse('CATEGORY_NOT_EMPTY'),
});
path(
  'menu.item.order',
  'Order the items of a category (every id exactly once)',
  { params: p(cat), body: json(mv.orderBody) },
  noContent,
  { 400: problemResponse('ORDER_MISMATCH') },
);
path(
  'menu.item.create',
  'Create an item, optionally with variants, modifier groups, allergens and a photo',
  { params: p(), body: json(mv.createItemBody) },
  { 201: { description: 'Created', ...json(EditorItemSchema) } },
  {
    400: problemResponse(
      'CATEGORY_NOT_FOUND, MODIFIER_GROUP_NOT_FOUND, ALLERGENS_NOT_DECLARED, MEDIA_NOT_READY, …',
    ),
    409: problemResponse('SKU_TAKEN, VARIANT_DEFAULT_REQUIRED, LIMIT_REACHED'),
  },
  '⚖️ Customers only see items with an explicit allergen declaration (an empty list needs confirmedNone: true).',
);
path(
  'menu.item.update',
  'Update an item (price changes are audited)',
  { params: p(itm), body: json(mv.updateItemBody) },
  itemOk,
  { 400: problemResponse('CATEGORY_NOT_FOUND, MEDIA_*'), 409: problemResponse('SKU_TAKEN') },
);
path('menu.item.delete', 'Delete an item (soft delete)', { params: p(itm) }, noContent);
path(
  'menu.item.groups',
  'Set the modifier groups of an item (in order)',
  { params: p(itm), body: json(mv.itemGroupsBody) },
  itemOk,
  { 400: problemResponse('MODIFIER_GROUP_NOT_FOUND') },
);
path(
  'menu.item.allergens',
  'Declare the allergens of an item',
  { params: p(itm), body: json(mv.allergensBody) },
  itemOk,
  { 400: problemResponse('ALLERGENS_NOT_DECLARED') },
);
path(
  'menu.item.availability',
  'Sold out / back in stock (cashier and kitchen too)',
  { params: p(itm), body: json(mv.availabilityBody) },
  itemOk,
  { 400: problemResponse('INVALID_SOLD_OUT_UNTIL') },
  '`soldOutUntil: "today"` means until 04:00 Copenhagen time.',
);
path(
  'menu.variant.create',
  'Add a variant (the first one becomes the default)',
  { params: p(itm), body: json(mv.createVariantBody) },
  { 201: { description: 'Created', ...json(VariantSchema) } },
  { 409: problemResponse('LIMIT_REACHED') },
);
path(
  'menu.variant.update',
  'Update a variant; isDefault: true moves the default here',
  { params: p({ ...itm, variantId: z.uuid() }), body: json(mv.updateVariantBody) },
  { 200: { description: 'Updated', ...json(VariantSchema) } },
  { 409: problemResponse('VARIANT_DEFAULT_REQUIRED') },
);
path(
  'menu.variant.delete',
  'Delete a variant',
  { params: p({ ...itm, variantId: z.uuid() }) },
  noContent,
  { 409: problemResponse('VARIANT_DEFAULT_REQUIRED') },
);
path(
  'menu.group.create',
  'Create a modifier group with its options',
  { params: p(), body: json(mv.createGroupBody) },
  { 201: { description: 'Created', ...json(GroupSchema) } },
  { 400: problemResponse('MODIFIER_RULE_INVALID'), 409: problemResponse('CODE_TAKEN') },
);
path(
  'menu.group.update',
  'Update a modifier group (applies to every item using it)',
  { params: p(grp), body: json(mv.updateGroupBody) },
  { 200: { description: 'Updated', ...json(GroupUpdatedSchema) } },
  { 400: problemResponse('MODIFIER_RULE_INVALID'), 409: problemResponse('CODE_TAKEN') },
);
path(
  'menu.group.delete',
  'Delete a modifier group (removed from all items)',
  { params: p(grp) },
  {
    200: {
      description: 'Deleted',
      ...json(z.object({ deleted: z.literal(true), affectedItemCount: z.number() })),
    },
  },
);
path(
  'menu.option.create',
  'Add an option',
  { params: p(grp), body: json(mv.createOptionBody) },
  { 201: { description: 'Created', ...json(OptionSchema) } },
  { 409: problemResponse('LIMIT_REACHED') },
);
path(
  'menu.option.update',
  'Update an option',
  { params: p({ ...grp, optionId: z.uuid() }), body: json(mv.updateOptionBody) },
  { 200: { description: 'Updated', ...json(OptionSchema) } },
);
path(
  'menu.option.delete',
  'Delete an option',
  { params: p({ ...grp, optionId: z.uuid() }) },
  noContent,
  { 400: problemResponse('MODIFIER_RULE_INVALID (group would have fewer than minSelect options)') },
);
path(
  'menu.option.availability',
  'Option sold out / back (cashier and kitchen too)',
  { params: p({ optionId: z.uuid() }), body: json(mv.optionAvailabilityBody) },
  { 200: { description: 'Updated', ...json(OptionSchema) } },
);

const importDescription =
  'Body: `text/csv` (columns category, sku, name_da, price [kr] required; name_en, description_da, description_en, ' +
  'vat_percent, allergens ["none" or "milk;gluten:may_contain"], dietary, variants ["Lille=79;Stor=99*"], ' +
  'modifier_groups [codes], delivery, pickup) or `application/json` (categories → items, modifierGroups). ' +
  'Items match by SKU, categories by Danish name, groups by code. A file with any error changes nothing. ' +
  'dryRun defaults to true and returns the exact diff.';
const importRequest = {
  query: mv.importQuery,
  body: {
    content: {
      'text/csv': { schema: z.string() },
      'application/json': { schema: z.record(z.string(), z.unknown()) },
    },
  },
};
const importErrors = {
  400: problemResponse('IMPORT_INVALID (with errors[{row, path, message}])'),
  415: problemResponse('UNSUPPORTED_MEDIA_TYPE'),
};
path(
  'menu.import',
  'Import a menu (CSV or JSON)',
  { params: p(), ...importRequest },
  { 200: { description: 'Result', ...json(ImportSummarySchema) } },
  importErrors,
  importDescription,
);

registry.registerPath({
  method: 'post',
  path: '/api/v1/admin/restaurants/{id}/menu/import',
  tags: ['Admin'],
  'x-permissions': ['admin.merchant.review'],
  summary: 'Import a menu for a restaurant (onboarding team)',
  description: importDescription,
  request: { params: z.object({ id: z.uuid() }), ...importRequest },
  responses: {
    200: { description: 'Result', ...json(ImportSummarySchema) },
    ...importErrors,
    401: problemResponse('UNAUTHORIZED'),
    403: problemResponse('FORBIDDEN'),
    ...notFound,
  },
} as Parameters<typeof registry.registerPath>[0]);

// ---------- Public ----------

registry.registerPath({
  method: 'get',
  path: '/api/v1/restaurants/{slug}/menu',
  tags: ['Public'],
  summary: 'Public menu: available items with declared allergens, current time windows only',
  description: [
    'Cache-Control: public, max-age=15. Live and paused restaurants only.',
    'F26 filters (all optional, combined with AND) only narrow the public menu: unavailable, sold-out, undeclared or out-of-window items never appear. Categories without matching items are left out; matching items get `fromPriceOre`. Without filters the response is unchanged. Unknown query parameters → 400.',
  ].join('\n\n'),
  request: { params: z.object({ slug: z.string() }), query: PublicMenuQueryDoc },
  responses: {
    200: { description: 'Menu', ...json(PublicMenuSchema) },
    400: problemResponse('VALIDATION_FAILED'),
    ...notFound,
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/v1/allergens',
  tags: ['Public'],
  summary: 'The 14 EU allergens (da/en)',
  responses: {
    200: {
      description: 'Allergens',
      ...json(
        z.object({
          items: z.array(z.object({ code: z.string(), nameDa: z.string(), nameEn: z.string() })),
        }),
      ),
    },
  },
});

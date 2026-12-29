import type { ItemVariant, MenuCategory, ModifierGroup, ModifierOption } from '../models/menu.js';
import type { EditorGroup, EditorItem } from '../services/menu.service.js';
import { imageOf, type PublicUrl } from './media.view.js';

const iso = (d: Date | null) => d?.toISOString() ?? null;
const hm = (t: string | null) => t && t.slice(0, 5);

export const categoryView = (c: MenuCategory) => ({
  id: c.id,
  nameDa: c.nameDa,
  nameEn: c.nameEn,
  descriptionDa: c.descriptionDa,
  descriptionEn: c.descriptionEn,
  sort: c.sort,
  availableWindow:
    c.availableFrom && c.availableUntil
      ? { from: hm(c.availableFrom)!, until: hm(c.availableUntil)! }
      : null,
});

export const variantView = (v: ItemVariant) => ({
  id: v.id,
  nameDa: v.nameDa,
  nameEn: v.nameEn,
  priceOre: v.priceOre,
  isDefault: v.isDefault,
  sort: v.sort,
});

export const optionView = (o: ModifierOption) => ({
  id: o.id,
  nameDa: o.nameDa,
  nameEn: o.nameEn,
  priceDeltaOre: o.priceDeltaOre,
  isAvailable: o.isAvailable,
  sort: o.sort,
});

const groupFields = (g: ModifierGroup) => ({
  id: g.id,
  code: g.code,
  nameDa: g.nameDa,
  nameEn: g.nameEn,
  minSelect: g.minSelect,
  maxSelect: g.maxSelect,
  required: g.minSelect >= 1,
  sort: g.sort,
});

export const groupView = (g: EditorGroup) => ({
  ...groupFields(g.group),
  options: g.options.map(optionView),
  /** Changing the group changes it for every one of these items (F08 §9). */
  affectedItemCount: g.usedByItems,
});

export const groupUpdatedView = (g: { group: ModifierGroup; usedByItems: number }) => ({
  ...groupFields(g.group),
  affectedItemCount: g.usedByItems,
});

/**
 * An item in the editor, with `issues` that keep it off the public menu (the merchant app shows
 * them as a checklist).
 */
export function editorItemView(e: EditorItem, url: PublicUrl, now = new Date()) {
  const i = e.item;
  const soldOut = i.soldOutUntil !== null && i.soldOutUntil > now;
  const issues: string[] = [];
  if (!i.allergensDeclaredAt) issues.push('ALLERGENS_NOT_DECLARED');
  if (!i.isAvailable) issues.push('UNAVAILABLE');
  if (soldOut) issues.push('SOLD_OUT');
  const defaultVariant = e.variants.find((v) => v.isDefault);
  return {
    id: i.id,
    categoryId: i.categoryId,
    sku: i.sku,
    nameDa: i.nameDa,
    nameEn: i.nameEn,
    descriptionDa: i.descriptionDa,
    descriptionEn: i.descriptionEn,
    basePriceOre: i.basePriceOre,
    /** What the customer pays by default: the default variant's price, else the base price. */
    priceOre: defaultVariant?.priceOre ?? i.basePriceOre,
    vatRateBp: i.vatRateBp,
    isAvailable: i.isAvailable,
    soldOutUntil: iso(i.soldOutUntil),
    dietaryFlags: i.dietaryFlags,
    deliveryAllowed: i.deliveryAllowed,
    pickupAllowed: i.pickupAllowed,
    minAge: i.minAge,
    allergensDeclared: i.allergensDeclaredAt !== null,
    allergens: e.allergens,
    variants: e.variants.map(variantView),
    modifierGroupIds: e.modifierGroupIds,
    image: imageOf(e.image, url),
    sort: i.sort,
    visibleToCustomers: issues.length === 0,
    issues,
  };
}

export function merchantMenuView(
  tree: {
    categories: { category: MenuCategory; items: EditorItem[] }[];
    modifierGroups: EditorGroup[];
  },
  url: PublicUrl,
) {
  const now = new Date();
  return {
    categories: tree.categories.map((c) => ({
      ...categoryView(c.category),
      items: c.items.map((i) => editorItemView(i, url, now)),
    })),
    modifierGroups: tree.modifierGroups.map(groupView),
  };
}

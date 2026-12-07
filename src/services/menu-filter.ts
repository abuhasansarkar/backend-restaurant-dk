import type { AllergenCode, DietaryLabel } from '../config/menu.js';
import type { PublicMenuCombo, PublicMenuItem } from './menu-public.service.js';

/**
 * F26: filters for one restaurant's public menu. They run on the menu that is already public
 * (cached and filtered for the clock), so they can only take items away: deleted, unavailable,
 * undeclared, sold-out and out-of-window items can never appear through a filter.
 */
export interface MenuFilters {
  q?: string;
  /** AND: an item must carry every flag. */
  dietary?: DietaryLabel[];
  /** Removed when an allergen is `contains` or `may_contain`. */
  excludeAllergens?: AllergenCode[];
  minPriceOre?: number;
  maxPriceOre?: number;
}

export const hasMenuFilters = (f: MenuFilters) =>
  f.q !== undefined ||
  !!f.dietary?.length ||
  !!f.excludeAllergens?.length ||
  f.minPriceOre !== undefined ||
  f.maxPriceOre !== undefined;

/**
 * The price an item can be had for: the lowest variant price, or the base price without
 * variants (the public `priceOre` is the base price then). Modifier prices never count.
 */
export const fromPriceOre = (item: Pick<PublicMenuItem, 'priceOre' | 'variants'>) =>
  item.variants.length ? Math.min(...item.variants.map((v) => v.priceOre)) : item.priceOre;

/** Case-insensitive, Unicode-aware (æ/ø/å ↔ Æ/Ø/Å); "aa" is not "å" (decision D20). */
export const foldText = (s: string) => s.normalize('NFC').toLocaleLowerCase('da');

export function itemMatches(item: PublicMenuItem, f: MenuFilters): boolean {
  if (f.q !== undefined) {
    const q = foldText(f.q);
    const text = [item.nameDa, item.nameEn, item.descriptionDa, item.descriptionEn];
    if (!text.some((t) => t && foldText(t).includes(q))) return false;
  }
  if (f.dietary?.length && !f.dietary.every((d) => item.dietaryFlags.includes(d))) return false;
  if (f.excludeAllergens?.length) {
    const excluded = new Set<string>(f.excludeAllergens);
    if (item.allergens.some((a) => excluded.has(a.code))) return false;
  }
  const price = fromPriceOre(item);
  if (f.minPriceOre !== undefined && price < f.minPriceOre) return false;
  if (f.maxPriceOre !== undefined && price > f.maxPriceOre) return false;
  return true;
}

/** Matching items with their `fromPriceOre`; categories left empty are removed. */
export function filterMenu<C extends { items: PublicMenuItem[] }>(categories: C[], f: MenuFilters) {
  return categories
    .map((c) => ({
      ...c,
      items: c.items
        .filter((i) => itemMatches(i, f))
        .map((i) => ({ ...i, fromPriceOre: fromPriceOre(i) })),
    }))
    .filter((c) => c.items.length > 0);
}

/**
 * F28: a combo passes only if every part that can be chosen passes: its `dietaryFlags` are the
 * labels all parts share and its `allergens` the union over all parts. `q` matches the combo's
 * own name and description; the price range uses `fromPriceOre`.
 */
export function comboMatches(combo: PublicMenuCombo, f: MenuFilters): boolean {
  if (f.q !== undefined) {
    const q = foldText(f.q);
    const text = [combo.nameDa, combo.nameEn, combo.descriptionDa, combo.descriptionEn];
    if (!text.some((t) => t && foldText(t).includes(q))) return false;
  }
  if (f.dietary?.length && !f.dietary.every((d) => combo.dietaryFlags.includes(d))) return false;
  if (f.excludeAllergens?.length) {
    const excluded = new Set<string>(f.excludeAllergens);
    if (combo.allergens.some((a) => excluded.has(a.code))) return false;
  }
  if (f.minPriceOre !== undefined && combo.fromPriceOre < f.minPriceOre) return false;
  if (f.maxPriceOre !== undefined && combo.fromPriceOre > f.maxPriceOre) return false;
  return true;
}

export const filterCombos = (combos: PublicMenuCombo[], f: MenuFilters) =>
  combos.filter((c) => comboMatches(c, f));

/** Shown on menus filtered by allergens or dietary labels. */
export const ALLERGEN_FILTER_NOTICE = {
  da: 'Filtrene bygger på restaurantens egne oplysninger om allergener og kost og er ingen medicinsk garanti. Spørg restauranten, hvis du har en alvorlig allergi.',
  en: "Filters use the restaurant's own allergen and dietary information and are not a medical guarantee. Ask the restaurant if you have a severe allergy.",
} as const;

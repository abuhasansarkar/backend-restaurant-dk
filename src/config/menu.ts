/** F08 menu settings and reference lists. */

/** The 14 EU allergens (Regulation 1169/2011, Annex II). Names are seeded in the migration. */
export const ALLERGEN_CODES = [
  'gluten',
  'crustaceans',
  'eggs',
  'fish',
  'peanuts',
  'soybeans',
  'milk',
  'nuts',
  'celery',
  'mustard',
  'sesame',
  'sulphites',
  'lupin',
  'molluscs',
] as const;
export type AllergenCode = (typeof ALLERGEN_CODES)[number];

export const ALLERGEN_LEVELS = ['contains', 'may_contain'] as const;
export type AllergenLevel = (typeof ALLERGEN_LEVELS)[number];

/** Informational; the restaurant is responsible for them. */
export const DIETARY_LABELS = [
  'vegetarian',
  'vegan',
  'gluten_free',
  'lactose_free',
  'halal',
  'spicy_1',
  'spicy_2',
  'spicy_3',
] as const;
export type DietaryLabel = (typeof DIETARY_LABELS)[number];

/** Prices include VAT. 25 % is the Danish standard rate (⚖️ confirm per item type with an accountant). */
export const DEFAULT_VAT_RATE_BP = 2500;
export const MAX_PRICE_ORE = 1_000_000;

export const MENU_LIMITS = {
  variantsPerItem: 50,
  optionsPerGroup: 100,
  groupsPerItem: 20,
  itemsPerRestaurant: 2000,
  categoriesPerRestaurant: 200,
  importBytes: 2 * 1024 * 1024,
} as const;

/** "Sold out for today" ends at this Copenhagen hour the next morning. */
export const SOLD_OUT_RESET_HOUR = 4;

/** Public menu: Redis cache TTL and HTTP max-age (sold-out changes show within this). */
export const PUBLIC_MENU_CACHE_TTL_S = 300;
export const PUBLIC_MENU_MAX_AGE_S = 15;

/** "Populære retter": items ordered most often over the last window, from real orders. */
export const POPULAR_WINDOW_DAYS = 30;
/** An item needs at least this many orders to count as popular (keeps one-off orders out). */
export const POPULAR_MIN_ORDERS = 3;
export const POPULAR_MAX_ITEMS = 6;
export const POPULAR_CACHE_TTL_S = 3600;
/** Next.js revalidation for menu changes is debounced (F08 §7). */
export const MENU_REVALIDATE_DEBOUNCE_MS = 5_000;

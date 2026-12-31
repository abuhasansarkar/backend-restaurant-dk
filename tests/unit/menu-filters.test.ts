import { describe, expect, it } from 'vitest';
import type { DiscoveryCard, SearchDish } from '../../src/services/discovery.service.js';
import { compareCards, compareSearch } from '../../src/services/discovery.service.js';
import {
  filterMenu,
  foldText,
  fromPriceOre,
  hasMenuFilters,
  itemMatches,
} from '../../src/services/menu-filter.js';
import type { PublicMenuItem } from '../../src/services/menu-public.service.js';
import {
  discoveryQuery,
  publicMenuQuery,
  searchQuery,
} from '../../src/validators/discovery.validators.js';

const item = (over: Partial<PublicMenuItem> = {}): PublicMenuItem => ({
  id: over.id ?? 'i1',
  nameDa: 'Ret',
  nameEn: null,
  descriptionDa: null,
  descriptionEn: null,
  priceOre: 5000,
  dietaryFlags: [],
  allergens: [],
  image: null,
  deliveryAllowed: true,
  pickupAllowed: true,
  minAge: null,
  variants: [],
  modifierGroups: [],
  ...over,
});
const allergen = (code: string, level: 'contains' | 'may_contain') => ({
  code,
  level,
  nameDa: code,
  nameEn: code,
});
const variant = (priceOre: number, isDefault = false) => ({
  id: `v${priceOre}`,
  nameDa: 'V',
  nameEn: null,
  priceOre,
  isDefault,
});

describe('F26 · menu filters (pure)', () => {
  it('from-price: base price, else the cheapest variant; modifiers never count', () => {
    expect(fromPriceOre(item({ priceOre: 7900 }))).toBe(7900);
    expect(
      fromPriceOre(item({ priceOre: 9900, variants: [variant(9900, true), variant(7900)] })),
    ).toBe(7900);
    const withExtras = item({
      priceOre: 5000,
      modifierGroups: [
        {
          id: 'g',
          nameDa: 'Ekstra',
          nameEn: null,
          minSelect: 1,
          maxSelect: 1,
          options: [{ id: 'o', nameDa: 'Ost', nameEn: null, priceDeltaOre: 1500 }],
        },
      ],
    });
    expect(fromPriceOre(withExtras)).toBe(5000);
  });

  it('text: case-insensitive in names and descriptions, da and en, with æ/ø/å', () => {
    const r = item({
      nameDa: 'Rødgrød med fløde',
      nameEn: 'Red berry pudding',
      descriptionDa: 'Med ÆBLER og blåbær',
    });
    for (const q of ['RØDGRØD', 'rødgrød', 'pudding', 'æbler', 'BLÅBÆR']) {
      expect(itemMatches(r, { q })).toBe(true);
    }
    expect(itemMatches(r, { q: 'roedgroed' })).toBe(false);
    expect(itemMatches(r, { q: 'blaabaer' })).toBe(false); // "aa" is not "å" (D20)
    expect(foldText('ÆØÅ')).toBe('æøå');
  });

  it('dietary: every requested flag (AND)', () => {
    const vegOnly = item({ dietaryFlags: ['vegetarian'] });
    const vegan = item({ dietaryFlags: ['vegetarian', 'vegan'] });
    expect(itemMatches(vegOnly, { dietary: ['vegetarian'] })).toBe(true);
    expect(itemMatches(vegOnly, { dietary: ['vegetarian', 'vegan'] })).toBe(false);
    expect(itemMatches(vegan, { dietary: ['vegetarian', 'vegan'] })).toBe(true);
  });

  it('allergens: contains and may_contain both exclude', () => {
    const contains = item({ allergens: [allergen('gluten', 'contains')] });
    const may = item({ allergens: [allergen('milk', 'may_contain')] });
    const none = item();
    expect(itemMatches(contains, { excludeAllergens: ['gluten'] })).toBe(false);
    expect(itemMatches(may, { excludeAllergens: ['milk'] })).toBe(false);
    expect(itemMatches(may, { excludeAllergens: ['gluten'] })).toBe(true);
    expect(itemMatches(none, { excludeAllergens: ['gluten', 'milk'] })).toBe(true);
  });

  it('price range is inclusive and uses the from-price', () => {
    const i = item({ priceOre: 9900, variants: [variant(9900, true), variant(5500)] });
    expect(itemMatches(i, { minPriceOre: 5500, maxPriceOre: 5500 })).toBe(true);
    expect(itemMatches(i, { maxPriceOre: 5499 })).toBe(false);
    expect(itemMatches(i, { minPriceOre: 5501 })).toBe(false);
  });

  it('empty categories go; matching items get fromPriceOre; no filter = no change', () => {
    const cats = [
      { id: 'a', items: [item({ id: 'x', dietaryFlags: ['vegan'] }), item({ id: 'y' })] },
      { id: 'b', items: [item({ id: 'z' })] },
    ];
    const out = filterMenu(cats, { dietary: ['vegan'] });
    expect(out.map((c) => c.id)).toEqual(['a']);
    expect(out[0]!.items).toEqual([{ ...cats[0]!.items[0], fromPriceOre: 5000 }]);
    expect(hasMenuFilters({})).toBe(false);
    expect(hasMenuFilters({ maxPriceOre: 0 })).toBe(true);
  });
});

describe('F26 · validators', () => {
  it('menu query: known codes only, de-duplicated, range in order, nothing unknown', () => {
    expect(
      publicMenuQuery.parse({
        dietary: ' Vegan , vegan,vegetarian',
        excludeAllergens: 'gluten,milk',
        minPriceOre: '0',
        maxPriceOre: '8000',
      }),
    ).toEqual({
      dietary: ['vegan', 'vegetarian'],
      excludeAllergens: ['gluten', 'milk'],
      minPriceOre: 0,
      maxPriceOre: 8000,
    });
    for (const bad of [
      { dietary: 'keto' },
      { dietary: '' },
      { dietary: ',' },
      { excludeAllergens: 'gluten,peanut' },
      { minPriceOre: '-1' },
      { minPriceOre: '1.5' },
      { minPriceOre: '9000', maxPriceOre: '8000' },
      { q: 'a' },
      { foo: 'bar' },
    ]) {
      expect(publicMenuQuery.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    expect(publicMenuQuery.parse({})).toEqual({});
  });

  it('search: sort defaults to relevance; price range validated', () => {
    const base = { lat: '55.67', lng: '12.56', q: 'pizza' };
    expect(searchQuery.parse(base).sort).toBe('relevance');
    expect(
      searchQuery.safeParse({ ...base, sort: 'price_asc', maxPriceOre: '10000' }).success,
    ).toBe(true);
    expect(searchQuery.safeParse({ ...base, minPriceOre: '2', maxPriceOre: '1' }).success).toBe(
      false,
    );
    expect(searchQuery.safeParse({ ...base, sort: 'price' }).success).toBe(false);
  });

  it('list: minRating 1–5 and sort=rating', () => {
    const base = { lat: '55.67', lng: '12.56' };
    expect(discoveryQuery.parse({ ...base, minRating: '4', sort: 'rating' })).toMatchObject({
      minRating: 4,
      sort: 'rating',
    });
    for (const minRating of ['0', '6', '4.5']) {
      expect(discoveryQuery.safeParse({ ...base, minRating }).success).toBe(false);
    }
  });
});

// ---------- ordering ----------

const card = (
  id: string,
  o: {
    name?: string;
    open?: boolean;
    rating?: { average: number; count: number } | null;
    eta?: number;
    distance?: number;
  } = {},
): DiscoveryCard =>
  ({
    restaurant: { id, name: o.name ?? id },
    distanceM: o.distance ?? 1000,
    etaMin: o.eta ?? 30,
    service: { acceptingOrders: o.open ?? true, nextOpenAt: null },
    rating: o.rating === undefined ? null : o.rating,
  }) as unknown as DiscoveryCard;

describe('F26 · ordering', () => {
  it('rating: open first; average, count, ETA, distance; hidden ratings last; id breaks ties', () => {
    const list = [
      card('hidden', { rating: null }),
      card('closed-5', { open: false, rating: { average: 5, count: 50 } }),
      card('b-4.5', { rating: { average: 4.5, count: 10 } }),
      card('a-4.6-5', { rating: { average: 4.6, count: 5 } }),
      card('c-4.6-9', { rating: { average: 4.6, count: 9 } }),
      card('e-4.6-9-far', { rating: { average: 4.6, count: 9 }, distance: 5000 }),
      card('z', { name: 'Same', rating: { average: 4, count: 5 } }),
      card('y', { name: 'Same', rating: { average: 4, count: 5 } }),
    ];
    expect(list.sort(compareCards('rating')).map((c) => c.restaurant.id)).toEqual([
      'c-4.6-9',
      'e-4.6-9-far',
      'a-4.6-5',
      'b-4.5',
      'y',
      'z',
      'hidden',
      'closed-5',
    ]);
  });

  it('search price sorts: by best shown dish, open first, no-dish matches last, stable ties', () => {
    const dish = (restaurantId: string, fromPriceOre: number): SearchDish => ({
      id: `${restaurantId}-${fromPriceOre}`,
      restaurantId,
      nameDa: 'x',
      nameEn: null,
      basePriceOre: fromPriceOre,
      fromPriceOre,
      onOffer: false,
      hasSizes: false,
      score: 1,
    });
    const dishes = new Map([
      ['a', [dish('a', 7900), dish('a', 12000)]],
      ['b', [dish('b', 9500)]],
      ['c', [dish('c', 9500)]],
      ['closed', [dish('closed', 100)]],
    ]);
    const relevance = new Map([
      ['a', 0.5],
      ['b', 0.5],
      ['c', 0.9],
      ['name-only', 1],
      ['closed', 1],
    ]);
    const list = () => [
      card('name-only', { name: 'N' }),
      card('b', { name: 'B' }),
      card('a', { name: 'A' }),
      card('c', { name: 'C' }),
      card('closed', { open: false }),
    ];
    const ids = (sort: 'price_asc' | 'price_desc' | 'relevance') =>
      list()
        .sort(compareSearch(sort, relevance, dishes))
        .map((c) => c.restaurant.id);
    // b and c tie at 95 kr.: c is more relevant.
    expect(ids('price_asc')).toEqual(['a', 'c', 'b', 'name-only', 'closed']);
    expect(ids('price_desc')).toEqual(['a', 'c', 'b', 'name-only', 'closed']);
    expect(ids('relevance')).toEqual(['name-only', 'c', 'a', 'b', 'closed']);
  });
});

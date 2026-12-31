import { NO_OFFERS } from '../../src/services/offer-price.js';
import type { MenuData } from '../../src/services/pricing.service.js';

/*
 * The shared pricing table (F12 §10): the cart (F12) and checkout (F13) must price these the
 * same way. One in-memory menu; each case is a configuration and its expected result.
 */
const R = 'r0000000-0000-4000-8000-000000000001';
const at = new Date('2026-12-07T11:00:00Z'); // 12:00 in Copenhagen
const row = <T extends object>(o: T) => ({
  restaurantId: R,
  createdAt: at,
  updatedAt: at,
  sort: 0,
  ...o,
});

const item = (id: string, basePriceOre: number, extra: Record<string, unknown> = {}) =>
  row({
    id,
    categoryId: 'cat',
    sku: null,
    nameDa: id,
    nameEn: null,
    descriptionDa: null,
    descriptionEn: null,
    basePriceOre,
    vatRateBp: 2500,
    isAvailable: true,
    soldOutUntil: null,
    dietaryFlags: [],
    deliveryAllowed: true,
    pickupAllowed: true,
    allergensDeclaredAt: at,
    deletedAt: null,
    ...extra,
  });

export const PRICING_AT = at;
export const PRICING_RESTAURANT = R;

export const PRICING_MENU = {
  items: new Map(
    [
      item('pizza', 8000),
      item('cola', 2500),
      item('lunch', 9900, { categoryId: 'lunchcat' }),
      item('pickup-only', 5000, { deliveryAllowed: false }),
      item('sold-out', 3000, { soldOutUntil: new Date('2026-12-07T20:00:00Z') }),
      item('sold-out-ended', 3000, { soldOutUntil: new Date('2026-12-07T10:00:00Z') }),
      item('undeclared', 3000, { allergensDeclaredAt: null }),
    ].map((i) => [i.id, i]),
  ),
  categories: new Map<string, object>([
    [
      'cat',
      row({
        id: 'cat',
        nameDa: 'Menu',
        nameEn: null,
        descriptionDa: null,
        descriptionEn: null,
        availableFrom: null,
        availableUntil: null,
        deletedAt: null,
      }),
    ],
    [
      'lunchcat',
      row({
        id: 'lunchcat',
        nameDa: 'Frokost',
        nameEn: null,
        descriptionDa: null,
        descriptionEn: null,
        availableFrom: '11:00:00',
        availableUntil: '14:00:00',
        deletedAt: null,
      }),
    ],
  ]),
  variantsByItem: new Map([
    [
      'pizza',
      [
        row({
          id: 'normal',
          itemId: 'pizza',
          nameDa: 'Normal',
          nameEn: null,
          priceOre: 8000,
          isDefault: true,
        }),
        row({
          id: 'large',
          itemId: 'pizza',
          nameDa: 'Stor',
          nameEn: null,
          priceOre: 11000,
          isDefault: false,
        }),
      ],
    ],
  ]),
  groupIdsByItem: new Map([['pizza', ['toppings', 'dressing']]]),
  groups: new Map([
    [
      'toppings',
      row({
        id: 'toppings',
        code: null,
        nameDa: 'Topping',
        nameEn: null,
        minSelect: 0,
        maxSelect: 2,
      }),
    ],
    [
      'dressing',
      row({
        id: 'dressing',
        code: null,
        nameDa: 'Dressing',
        nameEn: null,
        minSelect: 1,
        maxSelect: 1,
      }),
    ],
  ]),
  options: new Map(
    [
      row({
        id: 'cheese',
        groupId: 'toppings',
        nameDa: 'Ost',
        nameEn: null,
        priceDeltaOre: 1000,
        isAvailable: true,
      }),
      row({
        id: 'ham',
        groupId: 'toppings',
        nameDa: 'Skinke',
        nameEn: null,
        priceDeltaOre: 1500,
        isAvailable: true,
      }),
      row({
        id: 'truffle',
        groupId: 'toppings',
        nameDa: 'Trøffel',
        nameEn: null,
        priceDeltaOre: 4500,
        isAvailable: false,
      }),
      row({
        id: 'garlic',
        groupId: 'dressing',
        nameDa: 'Hvidløg',
        nameEn: null,
        priceDeltaOre: 0,
        isAvailable: true,
      }),
      row({
        id: 'chili',
        groupId: 'dressing',
        nameDa: 'Chili',
        nameEn: null,
        priceDeltaOre: 500,
        isAvailable: true,
      }),
    ].map((o) => [o.id, o]),
  ),
  offers: NO_OFFERS,
} as unknown as MenuData;

export interface PricingCase {
  name: string;
  itemId: string;
  variantId?: string | null;
  optionIds?: string[];
  fulfilment?: 'delivery' | 'pickup';
  at?: Date;
  /** Expected unit price, or the expected failure. */
  unitPriceOre?: number;
  error?: { code: 'ITEM_UNAVAILABLE' | 'MODIFIER_INVALID'; reason: string };
}

export const PRICING_CASES: PricingCase[] = [
  { name: 'base price, no variants', itemId: 'cola', unitPriceOre: 2500 },
  {
    name: 'default variant when none chosen',
    itemId: 'pizza',
    optionIds: ['garlic'],
    unitPriceOre: 8000,
  },
  {
    name: 'chosen variant',
    itemId: 'pizza',
    variantId: 'large',
    optionIds: ['garlic'],
    unitPriceOre: 11000,
  },
  {
    name: 'variant + options',
    itemId: 'pizza',
    variantId: 'large',
    optionIds: ['cheese', 'ham', 'chili'],
    unitPriceOre: 14000,
  },
  {
    name: 'option order does not matter',
    itemId: 'pizza',
    optionIds: ['chili', 'ham'],
    unitPriceOre: 10000,
  },
  {
    name: 'required group missing',
    itemId: 'pizza',
    error: { code: 'MODIFIER_INVALID', reason: 'GROUP_MIN' },
  },
  {
    name: 'too many in a group',
    itemId: 'pizza',
    optionIds: ['garlic', 'chili'],
    error: { code: 'MODIFIER_INVALID', reason: 'GROUP_MAX' },
  },
  {
    name: 'unavailable option',
    itemId: 'pizza',
    optionIds: ['garlic', 'truffle'],
    error: { code: 'MODIFIER_INVALID', reason: 'OPTION_UNAVAILABLE' },
  },
  {
    name: 'option of a group not on the item',
    itemId: 'cola',
    optionIds: ['cheese'],
    error: { code: 'MODIFIER_INVALID', reason: 'OPTION_NOT_ALLOWED' },
  },
  {
    name: 'unknown option',
    itemId: 'pizza',
    optionIds: ['garlic', 'nope'],
    error: { code: 'MODIFIER_INVALID', reason: 'OPTION_REMOVED' },
  },
  {
    name: 'unknown variant',
    itemId: 'pizza',
    variantId: 'gone',
    optionIds: ['garlic'],
    error: { code: 'ITEM_UNAVAILABLE', reason: 'VARIANT_REMOVED' },
  },
  {
    name: 'variant on an item without variants',
    itemId: 'cola',
    variantId: 'large',
    error: { code: 'ITEM_UNAVAILABLE', reason: 'VARIANT_REMOVED' },
  },
  { name: 'unknown item', itemId: 'nope', error: { code: 'ITEM_UNAVAILABLE', reason: 'REMOVED' } },
  {
    name: 'allergens not declared',
    itemId: 'undeclared',
    error: { code: 'ITEM_UNAVAILABLE', reason: 'UNAVAILABLE' },
  },
  {
    name: 'sold out now',
    itemId: 'sold-out',
    error: { code: 'ITEM_UNAVAILABLE', reason: 'SOLD_OUT' },
  },
  { name: 'sold-out mark ended', itemId: 'sold-out-ended', unitPriceOre: 3000 },
  { name: 'inside the category window', itemId: 'lunch', unitPriceOre: 9900 },
  {
    name: 'outside the category window (scheduled for the evening)',
    itemId: 'lunch',
    at: new Date('2026-12-07T18:00:00Z'),
    error: { code: 'ITEM_UNAVAILABLE', reason: 'OUTSIDE_HOURS' },
  },
  {
    name: 'not offered for delivery',
    itemId: 'pickup-only',
    fulfilment: 'delivery',
    error: { code: 'ITEM_UNAVAILABLE', reason: 'NOT_FOR_DELIVERY' },
  },
  { name: 'same item for pickup', itemId: 'pickup-only', fulfilment: 'pickup', unitPriceOre: 5000 },
];

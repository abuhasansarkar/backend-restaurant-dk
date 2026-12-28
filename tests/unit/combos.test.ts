import { describe, expect, it } from 'vitest';
import type { Combo, ComboSlot, ComboSlotChoice } from '../../src/models/combos.js';
import { MERCHANT_ROUTES } from '../../src/routes/merchant/merchant-route-table.js';
import { comboConfigHash } from '../../src/services/cart.service.js';
import { comboMatches } from '../../src/services/menu-filter.js';
import { comboAt, type PublicMenuItem } from '../../src/services/menu-public.service.js';
import {
  comboVatParts,
  selectCombo,
  type ComboData,
  type MenuData,
} from '../../src/services/pricing.service.js';
import { allocateProportional } from '../../src/utils/vat.js';
import { addCartItemBody } from '../../src/validators/cart.validators.js';
import { createComboBody, updateComboBody } from '../../src/validators/combo.validators.js';

const R = '0190a000-0000-7000-8000-00000000000a';
const id = (n: number) => `0190a000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const NOW = new Date('2026-12-07T12:00:00Z');

// ---------- a small pizzeria: 2 pizzas (one with a large variant), a drink at 12 % ----------

const CATEGORY = {
  id: id(1),
  restaurantId: R,
  deletedAt: null,
  availableFrom: null,
  availableUntil: null,
};
const item = (
  n: number,
  nameDa: string,
  basePriceOre: number,
  over: Record<string, unknown> = {},
) => ({
  id: id(n),
  restaurantId: R,
  categoryId: CATEGORY.id,
  nameDa,
  nameEn: null,
  basePriceOre,
  vatRateBp: 2500,
  isAvailable: true,
  soldOutUntil: null,
  deliveryAllowed: true,
  pickupAllowed: true,
  allergensDeclaredAt: NOW,
  deletedAt: null,
  ...over,
});
const margherita = item(10, 'Margherita', 8000);
const pepperoni = item(11, 'Pepperoni', 9000);
const cola = item(12, 'Cola', 2500, { vatRateBp: 1200 });
const large = {
  id: id(20),
  restaurantId: R,
  itemId: pepperoni.id,
  nameDa: 'Stor',
  nameEn: null,
  priceOre: 11000,
  isDefault: false,
};

function menuOf(over: { items?: Record<string, unknown>[] } = {}): MenuData {
  const items = over.items ?? [margherita, pepperoni, cola];
  return {
    items: new Map(items.map((i) => [i.id as string, i])),
    categories: new Map([[CATEGORY.id, CATEGORY]]),
    variantsByItem: new Map([[pepperoni.id, [large]]]),
    groupIdsByItem: new Map(),
    groups: new Map(),
    options: new Map(),
  } as unknown as MenuData;
}

const combo: Combo = {
  id: id(30),
  restaurantId: R,
  categoryId: null,
  nameDa: 'Pizzamenu',
  nameEn: null,
  descriptionDa: null,
  descriptionEn: null,
  priceOre: 11900,
  isAvailable: true,
  sort: 0,
  version: 1,
  deletedAt: null,
  createdAt: NOW,
  updatedAt: NOW,
};
const slot = (n: number, sort: number, over: Partial<ComboSlot> = {}): ComboSlot => ({
  id: id(n),
  restaurantId: R,
  comboId: combo.id,
  nameDa: `Slot ${n}`,
  nameEn: null,
  minSelect: 1,
  maxSelect: 1,
  allowRepeat: false,
  sort,
  ...over,
});
const choice = (n: number, slotId: string, itemId: string, over: Partial<ComboSlotChoice> = {}) =>
  ({
    id: id(n),
    restaurantId: R,
    slotId,
    itemId,
    variantId: null,
    supplementOre: 0,
    sort: 0,
    ...over,
  }) satisfies ComboSlotChoice;

const pizzas = slot(40, 0, {
  nameDa: 'Vælg 2 pizzaer',
  minSelect: 2,
  maxSelect: 2,
  allowRepeat: true,
});
const drinks = slot(41, 1, { nameDa: 'Vælg en drik' });
const cMargherita = choice(50, pizzas.id, margherita.id);
const cPepperoniLarge = choice(51, pizzas.id, pepperoni.id, {
  variantId: large.id,
  supplementOre: 1500,
});
const cCola = choice(52, drinks.id, cola.id);

function dataOf(over: Partial<Combo> = {}, slotOver: Partial<ComboSlot> = {}): ComboData {
  return {
    combos: new Map([[combo.id, { ...combo, ...over }]]),
    slotsByCombo: new Map([[combo.id, [{ ...pizzas, ...slotOver }, drinks]]]),
    choicesBySlot: new Map([
      [pizzas.id, [cMargherita, cPepperoniLarge]],
      [drinks.id, [cCola]],
    ]),
  };
}
const pick = (c: ComboSlotChoice, qty = 1) => ({ slotId: c.slotId, choiceId: c.id, qty });

describe('selectCombo', () => {
  it('price = combo price + supplements × qty; parts in slot order with their variant', () => {
    const r = selectCombo(
      menuOf(),
      dataOf(),
      R,
      combo.id,
      [pick(cCola), pick(cPepperoniLarge, 1), pick(cMargherita, 1)],
      { at: NOW, fulfilment: 'delivery' },
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.unitPriceOre).toBe(11900 + 1500);
    expect(r.components.map((c) => [c.item.nameDa, c.variant?.nameDa ?? null, c.qty])).toEqual([
      ['Pepperoni', 'Stor', 1],
      ['Margherita', null, 1],
      ['Cola', null, 1],
    ]);
    const twice = selectCombo(menuOf(), dataOf(), R, combo.id, [
      pick(cPepperoniLarge, 2),
      pick(cCola),
    ]);
    expect(twice.ok && twice.unitPriceOre).toBe(11900 + 3000);
  });

  it('slot rules: min, max, repeat, unknown choice', () => {
    const fail = (picks: ReturnType<typeof pick>[], slotOver: Partial<ComboSlot> = {}) => {
      const r = selectCombo(menuOf(), dataOf({}, slotOver), R, combo.id, picks);
      return r.ok
        ? 'ok'
        : `${r.code}:${r.reason}:${r.groupId === pizzas.id ? 'pizzas' : r.groupId === drinks.id ? 'drinks' : r.groupId}`;
    };
    expect(fail([pick(cMargherita), pick(cCola)])).toBe('MODIFIER_INVALID:SLOT_MIN:pizzas');
    expect(fail([pick(cMargherita, 3), pick(cCola)])).toBe('MODIFIER_INVALID:SLOT_MAX:pizzas');
    expect(fail([pick(cMargherita, 2)])).toBe('MODIFIER_INVALID:SLOT_MIN:drinks');
    expect(fail([pick(cMargherita, 2), pick(cCola), { ...pick(cCola), choiceId: id(99) }])).toBe(
      'MODIFIER_INVALID:CHOICE_REMOVED:drinks',
    );
    expect(fail([pick(cMargherita, 2), pick(cCola)], { allowRepeat: false })).toBe(
      'MODIFIER_INVALID:REPEAT_NOT_ALLOWED:pizzas',
    );
    expect(fail([pick(cMargherita), pick(cMargherita), pick(cCola)])).toBe('ok');
    // A choice of another slot is not a choice of this one.
    expect(fail([{ slotId: drinks.id, choiceId: cMargherita.id, qty: 1 }])).toBe(
      'MODIFIER_INVALID:CHOICE_REMOVED:drinks',
    );
  });

  it('a part that cannot be ordered fails the line with its reason', () => {
    const picks = [pick(cPepperoniLarge, 2), pick(cCola)];
    const at = { at: NOW, fulfilment: 'pickup' as const };
    const reason = (menu: MenuData, data = dataOf()) => {
      const r = selectCombo(menu, data, R, combo.id, picks, at);
      return r.ok ? 'ok' : `${r.code}:${r.reason}`;
    };
    expect(reason(menuOf())).toBe('ok');
    const soldOut = { ...cola, soldOutUntil: new Date(NOW.getTime() + 60_000) };
    expect(reason(menuOf({ items: [margherita, pepperoni, soldOut] }))).toBe(
      'ITEM_UNAVAILABLE:SOLD_OUT',
    );
    const undeclared = { ...cola, allergensDeclaredAt: null };
    expect(reason(menuOf({ items: [margherita, pepperoni, undeclared] }))).toBe(
      'ITEM_UNAVAILABLE:UNAVAILABLE',
    );
    const deliveryOnly = { ...cola, pickupAllowed: false };
    expect(reason(menuOf({ items: [margherita, pepperoni, deliveryOnly] }))).toBe(
      'ITEM_UNAVAILABLE:NOT_FOR_PICKUP',
    );
    const noVariant = menuOf();
    noVariant.variantsByItem.set(pepperoni.id, []);
    expect(reason(noVariant)).toBe('ITEM_UNAVAILABLE:VARIANT_REMOVED');
    expect(reason(menuOf(), dataOf({ isAvailable: false }))).toBe('ITEM_UNAVAILABLE:UNAVAILABLE');
    expect(reason(menuOf(), dataOf({ deletedAt: NOW }))).toBe('ITEM_UNAVAILABLE:REMOVED');
    const other = selectCombo(menuOf(), dataOf(), id(777), combo.id, picks);
    expect(other.ok ? 'ok' : other.reason).toBe('REMOVED');
  });
});

describe('combo VAT split (D18)', () => {
  it('by the parts’ own prices, largest remainder, exact', () => {
    const r = selectCombo(menuOf(), dataOf(), R, combo.id, [pick(cMargherita, 2), pick(cCola)]);
    if (!r.ok) throw new Error('not ok');
    // Weights: 2 × 80 kr @ 25 %, 25 kr @ 12 % → 160 : 25 of 119 kr.
    const parts = comboVatParts(r.components, 11900);
    expect(parts).toEqual([
      { rateBp: 2500, grossOre: 10292 },
      { rateBp: 1200, grossOre: 1608 },
    ]);
    expect(parts.reduce((s, p) => s + p.grossOre, 0)).toBe(11900);
    expect(comboVatParts(r.components, 0)).toEqual([]);
  });

  it('allocateProportional: always the exact amount, also above the weights; free parts', () => {
    for (let amount = 0; amount <= 600; amount += 7) {
      const out = allocateProportional(amount, [
        { rateBp: 2500, grossOre: 101 },
        { rateBp: 1200, grossOre: 199 },
        { rateBp: 0, grossOre: 0 },
      ]);
      expect([...out.values()].reduce((s, v) => s + v, 0)).toBe(amount);
      expect(out.has(0)).toBe(false);
    }
    expect(
      allocateProportional(500, [
        { rateBp: 1200, grossOre: 0 },
        { rateBp: 2500, grossOre: 0 },
      ]),
    ).toEqual(new Map([[2500, 500]]));
    expect(() => allocateProportional(-1, [{ rateBp: 2500, grossOre: 1 }])).toThrow(RangeError);
    expect(() => allocateProportional(1, [])).toThrow(RangeError);
  });
});

describe('the public combo (comboAt) and filters', () => {
  const pub = (i: { id: string; nameDa: string }, over: Partial<PublicMenuItem> = {}) =>
    ({
      id: i.id,
      nameDa: i.nameDa,
      allergens: [],
      dietaryFlags: [],
      variants: [],
      ...over,
    }) as unknown as PublicMenuItem;
  const cached = {
    id: combo.id,
    categoryId: null,
    nameDa: 'Pizzamenu',
    nameEn: 'Pizza deal',
    descriptionDa: null,
    descriptionEn: null,
    priceOre: 11900,
    image: null,
    slots: [
      {
        id: pizzas.id,
        nameDa: 'Pizza',
        nameEn: null,
        minSelect: 2,
        maxSelect: 2,
        allowRepeat: false,
        choices: [
          {
            id: cMargherita.id,
            itemId: margherita.id,
            nameDa: 'Margherita',
            nameEn: null,
            variant: null,
            supplementOre: 500,
          },
          {
            id: cPepperoniLarge.id,
            itemId: pepperoni.id,
            nameDa: 'Pepperoni',
            nameEn: null,
            variant: null,
            supplementOre: 0,
          },
          {
            id: id(53),
            itemId: id(13),
            nameDa: 'Hawaii',
            nameEn: null,
            variant: null,
            supplementOre: 1000,
          },
        ],
      },
      {
        id: drinks.id,
        nameDa: 'Drik',
        nameEn: null,
        minSelect: 1,
        maxSelect: 1,
        allowRepeat: false,
        choices: [
          {
            id: cCola.id,
            itemId: cola.id,
            nameDa: 'Cola',
            nameEn: null,
            variant: null,
            supplementOre: 0,
          },
        ],
      },
    ],
  };
  const visible = new Map([
    [
      margherita.id,
      pub(margherita, {
        allergens: [{ code: 'gluten', level: 'may_contain', nameDa: 'Gluten', nameEn: 'Gluten' }],
        dietaryFlags: ['vegetarian', 'halal'],
      }),
    ],
    [
      pepperoni.id,
      pub(pepperoni, {
        allergens: [
          { code: 'gluten', level: 'contains', nameDa: 'Gluten', nameEn: 'Gluten' },
          { code: 'milk', level: 'contains', nameDa: 'Mælk', nameEn: 'Milk' },
        ],
        dietaryFlags: ['halal'],
      }),
    ],
    [cola.id, pub(cola, { dietaryFlags: ['vegan', 'halal'] })],
  ]);

  it('only parts on the menu now; union of allergens (strongest), shared labels, from-price', () => {
    const c = comboAt(cached, visible)!;
    expect(c.slots[0]!.choices.map((x) => x.nameDa)).toEqual(['Margherita', 'Pepperoni']); // Hawaii is not on the menu
    expect(c.allergens.map((a) => [a.code, a.level])).toEqual([
      ['gluten', 'contains'],
      ['milk', 'contains'],
    ]);
    expect(c.allergensDependOnChoices).toBe(true);
    expect(c.dietaryFlags).toEqual(['halal']);
    // Two different pizzas needed: the two cheapest supplements (0 + 5 kr).
    expect(c.fromPriceOre).toBe(11900 + 500);
    // With repeats one cheapest choice twice.
    const repeat = {
      ...cached,
      slots: [{ ...cached.slots[0]!, allowRepeat: true }, cached.slots[1]!],
    };
    expect(comboAt(repeat, visible)!.fromPriceOre).toBe(11900);
  });

  it('a slot that cannot be filled hides the combo', () => {
    const noPepperoni = new Map([...visible].filter(([k]) => k !== pepperoni.id));
    expect(comboAt(cached, noPepperoni)).toBeNull(); // 2 different pizzas needed, 1 left
    const noCola = new Map([...visible].filter(([k]) => k !== cola.id));
    expect(comboAt(cached, noCola)).toBeNull();
  });

  it('filters: every possible part must pass', () => {
    const c = comboAt(cached, visible)!;
    expect(comboMatches(c, { q: 'pizza' })).toBe(true);
    expect(comboMatches(c, { q: 'margherita' })).toBe(false); // the combo's own text only
    expect(comboMatches(c, { dietary: ['halal'] })).toBe(true);
    expect(comboMatches(c, { dietary: ['vegetarian'] })).toBe(false);
    expect(comboMatches(c, { excludeAllergens: ['milk'] })).toBe(false);
    expect(comboMatches(c, { excludeAllergens: ['eggs'] })).toBe(true);
    expect(comboMatches(c, { maxPriceOre: 12399 })).toBe(false);
    expect(comboMatches(c, { minPriceOre: 12400, maxPriceOre: 12400 })).toBe(true);
  });
});

describe('combo validators and cart lines', () => {
  const body = {
    nameDa: 'Pizzamenu',
    priceOre: 11900,
    slots: [{ nameDa: 'Pizza', choices: [{ itemId: id(10) }] }],
  };
  it('create: defaults, rules and unknown fields', () => {
    expect(createComboBody.parse(body).slots[0]).toMatchObject({
      minSelect: 1,
      maxSelect: 1,
      allowRepeat: false,
      choices: [{ itemId: id(10), supplementOre: 0 }],
    });
    for (const bad of [
      { ...body, slots: [] },
      { ...body, priceOre: -1 },
      { ...body, priceOre: 1.5 },
      { ...body, commission: 1 },
      { ...body, slots: [{ ...body.slots[0], minSelect: 3, maxSelect: 2 }] },
      { ...body, slots: [{ ...body.slots[0], maxSelect: 6 }] },
      { ...body, slots: [{ ...body.slots[0], choices: [] }] },
      { ...body, slots: [{ ...body.slots[0], choices: [{ itemId: id(10) }, { itemId: id(10) }] }] },
      { ...body, slots: Array.from({ length: 7 }, () => body.slots[0]) },
    ]) {
      expect(createComboBody.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    // The same item as two sizes is fine.
    expect(
      createComboBody.safeParse({
        ...body,
        slots: [
          { nameDa: 'P', choices: [{ itemId: id(10) }, { itemId: id(10), variantId: id(20) }] },
        ],
      }).success,
    ).toBe(true);
  });
  it('update: version and something to change', () => {
    expect(updateComboBody.safeParse({ version: 1, priceOre: 100 }).success).toBe(true);
    expect(updateComboBody.safeParse({ version: 1 }).success).toBe(false);
    expect(updateComboBody.safeParse({ priceOre: 100 }).success).toBe(false);
  });
  it('cart: an item or a combo, never both', () => {
    const picks = [{ slotId: id(40), choiceId: id(50), qty: 2 }];
    expect(addCartItemBody.safeParse({ comboId: id(30), choices: picks }).success).toBe(true);
    expect(addCartItemBody.safeParse({ itemId: id(10) }).success).toBe(true);
    for (const bad of [
      {},
      { itemId: id(10), comboId: id(30), choices: picks },
      { comboId: id(30) },
      { comboId: id(30), choices: picks, optionIds: [id(60)] },
      { comboId: id(30), choices: picks, variantId: id(20) },
      { itemId: id(10), choices: picks },
      { comboId: id(30), choices: [...picks, picks[0]] },
      { comboId: id(30), choices: [{ ...picks[0], qty: 0 }] },
    ]) {
      expect(addCartItemBody.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });
  it('the same parts in any order are the same line', () => {
    const a = { slotId: id(40), choiceId: id(50), qty: 1 };
    const b = { slotId: id(41), choiceId: id(52), qty: 1 };
    expect(comboConfigHash(id(30), [a, b], null)).toBe(comboConfigHash(id(30), [b, a], null));
    expect(comboConfigHash(id(30), [a, b], null)).not.toBe(comboConfigHash(id(30), [a, b], 'x'));
    expect(comboConfigHash(id(30), [a], null)).not.toBe(
      comboConfigHash(id(30), [{ ...a, qty: 2 }], null),
    );
  });
  it('routes: under the menu, read with menu.read, changed with menu.write', () => {
    const rows = MERCHANT_ROUTES.filter((r) => r.id.startsWith('combo.'));
    expect(rows).toHaveLength(6);
    for (const r of rows) {
      expect(r.path.startsWith('/restaurants/:restaurantId/menu/combos')).toBe(true);
      expect(r.permission).toBe(r.method === 'get' ? 'menu.read' : 'menu.write');
    }
  });
});

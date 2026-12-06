import { describe, expect, it, vi } from 'vitest';
import { handleMenuEvent } from '../../src/jobs/handlers/menu-events.handler.js';
import { handleRestaurantEvent } from '../../src/jobs/handlers/restaurant-events.handler.js';
import {
  csvToImport,
  parseKroner,
  validateImport,
} from '../../src/services/menu-import.service.js';
import { soldOutUntilEndOfDay, windowOpen } from '../../src/services/menu.service.js';
import { copenhagenToUtc } from '../../src/utils/time.js';

const cph = (date: string, time: string) => {
  const [h, m] = time.split(':').map(Number) as [number, number];
  return copenhagenToUtc(date, h * 60 + m);
};

describe('category time windows (Copenhagen)', () => {
  it('normal, cross-midnight, until 24:00, none', () => {
    expect(windowOpen('11:00', '15:00', cph('2026-12-07', '11:00'))).toBe(true);
    expect(windowOpen('11:00', '15:00', cph('2026-12-07', '14:59'))).toBe(true);
    expect(windowOpen('11:00', '15:00', cph('2026-12-07', '15:00'))).toBe(false);
    expect(windowOpen('11:00', '15:00', cph('2026-12-07', '10:59'))).toBe(false);
    // Late-night menu 22:00–03:00
    expect(windowOpen('22:00', '03:00', cph('2026-12-07', '23:30'))).toBe(true);
    expect(windowOpen('22:00', '03:00', cph('2026-12-08', '02:59'))).toBe(true);
    expect(windowOpen('22:00', '03:00', cph('2026-12-08', '03:00'))).toBe(false);
    expect(windowOpen('22:00', '03:00', cph('2026-12-07', '12:00'))).toBe(false);
    expect(windowOpen('18:00:00', '24:00:00', cph('2026-12-07', '23:59'))).toBe(true);
    expect(windowOpen(null, null, cph('2026-12-07', '04:00'))).toBe(true);
    // Summer time (CEST) uses local time too.
    expect(windowOpen('11:00', '15:00', new Date('2026-07-01T09:30:00Z'))).toBe(true); // 11:30 CEST
  });
});

describe('sold out for today', () => {
  it('ends at 04:00 Copenhagen time the next business morning', () => {
    expect(soldOutUntilEndOfDay(cph('2026-12-07', '20:00')).toISOString()).toBe(
      cph('2026-12-08', '04:00').toISOString(),
    );
    // After midnight but before 04:00 it is still "tonight".
    expect(soldOutUntilEndOfDay(cph('2026-12-08', '01:30')).toISOString()).toBe(
      cph('2026-12-08', '04:00').toISOString(),
    );
    // Across the October clock change.
    expect(soldOutUntilEndOfDay(cph('2026-10-24', '21:00')).toISOString()).toBe(
      '2026-10-25T03:00:00.000Z',
    );
  });
});

describe('parseKroner', () => {
  it.each([
    ['89', 8900],
    ['89,50', 8950],
    ['89.5', 8950],
    ['1.089,00', 108900],
    ['129 kr', 12900],
    ['kr. 45', 4500],
    ['0', 0],
  ])('%s → %i øre', (input, ore) => expect(parseKroner(input)).toBe(ore));
  it.each(['', 'abc', '12,345', '1,2,3'])('rejects %j', (input) =>
    expect(parseKroner(input)).toBeNull(),
  );
});

describe('CSV import', () => {
  it('parses Danish CSV (semicolon, BOM, comma decimals, æøå)', () => {
    // Lists inside a field use ";" too, so those fields are quoted.
    const proper = [
      '﻿category;sku;name_da;name_en;price;allergens;dietary;variants;modifier_groups;pickup',
      'Pizza;P1;Margherita;;89;"gluten;milk:may_contain";vegetarian;"Lille=79;Stor=99*;Familie=189";toppings;ja',
      'Pizza;P2;Pepperoni;;95;none;;;;',
      'Smørrebrød;S1;Æg & rejer;Egg & shrimp;65,50;"eggs;crustaceans";;;;nej',
    ].join('\n');
    const { data, errors } = csvToImport(proper);
    expect(errors).toEqual([]);
    const v = validateImport(data);
    expect(v.errors).toEqual([]);
    const [pizza, smorrebrod] = v.data!.categories;
    expect(pizza!.nameDa).toBe('Pizza');
    expect(pizza!.items[0]).toMatchObject({
      sku: 'P1',
      priceOre: 8900,
      allergens: [
        { code: 'gluten', level: 'contains' },
        { code: 'milk', level: 'may_contain' },
      ],
      dietaryFlags: ['vegetarian'],
      variants: [
        { nameDa: 'Lille', priceOre: 7900, isDefault: false },
        { nameDa: 'Stor', priceOre: 9900, isDefault: true },
        { nameDa: 'Familie', priceOre: 18900, isDefault: false },
      ],
      modifierGroups: ['toppings'],
      pickupAllowed: true,
    });
    expect(pizza!.items[1]!.allergens).toBe('none');
    expect(smorrebrod).toMatchObject({ nameDa: 'Smørrebrød' });
    expect(smorrebrod!.items[0]).toMatchObject({
      nameDa: 'Æg & rejer',
      nameEn: 'Egg & shrimp',
      priceOre: 6550,
      pickupAllowed: false,
    });
  });

  it('reports errors with row numbers', () => {
    const bad = [
      'category,sku,name_da,price,allergens',
      'Pizza,P1,Margherita,89,gluten',
      'Pizza,P1,Dobbelt,90,none',
      'Pizza,P3,,abc,peanut',
      ',P4,Uden kategori,50,',
    ].join('\n');
    const { data, errors } = csvToImport(bad);
    expect(errors).toEqual(
      expect.arrayContaining([
        { row: 4, message: 'price is not a valid amount' },
        { row: 5, message: 'category is empty' },
      ]),
    );
    // Schema errors also carry the CSV row.
    const v = validateImport(data);
    expect(v.data).toBeNull();
    expect(v.errors.some((e) => e.row === 4 && e.path?.endsWith('nameDa'))).toBe(true);
    expect(v.errors.some((e) => e.row === 4 && e.path?.includes('allergens'))).toBe(true);

    const dup = csvToImport('category,sku,name_da,price\nA,X,One,1\nA,X,Two,2');
    expect(validateImport(dup.data).errors).toEqual([
      expect.objectContaining({ row: 3, message: 'duplicate sku "X"' }),
    ]);
    expect(csvToImport('sku,name_da\nX,Y').errors.map((e) => e.message)).toEqual([
      'Missing column "category"',
      'Missing column "price"',
    ]);
  });

  it('validates modifier group rules in JSON imports', () => {
    const v = validateImport({
      modifierGroups: [
        { code: 'sauce', nameDa: 'Sauce', minSelect: 2, maxSelect: 1, options: [{ nameDa: 'A' }] },
      ],
      categories: [{ nameDa: 'X', items: [{ sku: 'a', nameDa: 'A', priceOre: 100 }] }],
    });
    expect(v.errors[0]!.message).toContain('MODIFIER_RULE_INVALID');
  });
});

describe('menu revalidation', () => {
  it('menu.changed schedules a debounced revalidation; the job revalidates menu + restaurant tags', async () => {
    const schedule = vi.fn().mockResolvedValue(undefined);
    await handleMenuEvent(
      {
        outboxId: 1,
        aggregate: 'restaurant',
        aggregateId: 'r1',
        eventType: 'menu.changed',
        payload: { restaurantId: 'r1', slug: 'pizza' },
        occurredAt: '',
      },
      { scheduleMenuRevalidation: schedule },
    );
    expect(schedule).toHaveBeenCalledWith('r1', 'pizza');

    const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    await handleRestaurantEvent(
      {
        outboxId: 0,
        aggregate: 'restaurant',
        aggregateId: 'r1',
        eventType: 'menu.revalidate',
        payload: { restaurantId: 'r1', slug: 'pizza' },
        occurredAt: '',
      },
      { revalidate: { url: 'https://web.test/r', secret: 's'.repeat(32) }, fetch },
    );
    expect(JSON.parse(fetch.mock.calls[0]![1].body)).toEqual({
      event: 'menu.revalidate',
      tags: ['restaurant:r1', 'menu:r1', 'discovery'],
      paths: ['/r/pizza'],
    });
  });
});

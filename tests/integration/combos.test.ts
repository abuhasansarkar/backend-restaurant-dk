import { and, eq } from 'drizzle-orm';
import type { Express } from 'express';
import request from 'supertest';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { auditLogs } from '../../src/models/audit.js';
import { combos as combosTable } from '../../src/models/combos.js';
import { coupons } from '../../src/models/coupons.js';
import {
  itemVariants,
  menuCategories,
  menuItemAllergens,
  menuItems,
} from '../../src/models/menu.js';
import { restaurants } from '../../src/models/merchants.js';
import { orderItems } from '../../src/models/orders.js';
import { outbox } from '../../src/models/platform.js';
import { createAccessService } from '../../src/services/access.service.js';
import {
  createMembershipService,
  type MembershipService,
} from '../../src/services/membership.service.js';
import { createTokenService } from '../../src/services/token.service.js';
import { includedVat } from '../../src/utils/vat.js';
import { createOrderFixtures, type Client, type Shop } from '../helpers/order-fixtures.js';
import { startTestInfra, testConfig, type TestInfra } from '../helpers/test-app.js';

let infra: TestInfra;
let app: Express;
let memberships: MembershipService;
const tokens = createTokenService(testConfig().auth.accessTokenSecret);

beforeAll(async () => {
  infra = await startTestInfra();
  app = infra.makeApp();
  memberships = createMembershipService({
    db: infra.deps.db,
    access: createAccessService({ db: infra.deps.db, redis: infra.deps.redis }),
  });
});

afterAll(async () => {
  await infra?.stop();
});

const fx = createOrderFixtures(() => ({ infra, app, memberships }), tokens);
const { shop, customer, orderRow } = fx;
type Role = 'owner' | 'manager' | 'cashier' | 'kitchen' | 'driver';

// ---------- fixtures ----------

/** Pizzas (one with a large size), a drink at 12 % (to test a VAT split), next to the shop's dish. */
async function pizzeria(s: Shop) {
  const db = infra.deps.db;
  const item = async (
    nameDa: string,
    basePriceOre: number,
    allergens: { code: string; level: 'contains' | 'may_contain' }[],
    over: Partial<typeof menuItems.$inferInsert> = {},
  ) => {
    const [row] = await db
      .insert(menuItems)
      .values({
        restaurantId: s.id,
        categoryId: s.dish.categoryId,
        nameDa,
        basePriceOre,
        allergensDeclaredAt: new Date(),
        ...over,
      })
      .returning();
    if (allergens.length) {
      await db.insert(menuItemAllergens).values(
        allergens.map((a) => ({
          restaurantId: s.id,
          itemId: row!.id,
          allergenCode: a.code,
          level: a.level,
        })),
      );
    }
    return row!;
  };
  const margherita = await item(
    'Margherita',
    8000,
    [
      { code: 'gluten', level: 'contains' },
      { code: 'milk', level: 'contains' },
    ],
    { dietaryFlags: ['vegetarian'] },
  );
  const pepperoni = await item('Pepperoni', 9000, [{ code: 'gluten', level: 'contains' }]);
  const [, large] = await db
    .insert(itemVariants)
    .values([
      {
        restaurantId: s.id,
        itemId: pepperoni.id,
        nameDa: 'Normal',
        priceOre: 9000,
        isDefault: true,
      },
      { restaurantId: s.id, itemId: pepperoni.id, nameDa: 'Stor', priceOre: 11000, sort: 1 },
    ])
    .returning();
  const cola = await item('Cola', 2500, [], {
    vatRateBp: 1200,
    dietaryFlags: ['vegetarian', 'vegan'],
  });
  return { margherita, pepperoni, large: large!, cola };
}
type Pizzeria = Awaited<ReturnType<typeof pizzeria>>;

const api = (
  s: Shop,
  method: 'get' | 'post' | 'patch' | 'delete',
  path = '',
  body?: object,
  role: Role = 'manager',
) => {
  const url = `/api/v1/merchant/restaurants/${s.id}/menu/combos${path}`;
  const r = request(app)[method](url).set('Authorization', s.staff[role].bearer);
  return body ? r.send(body) : r;
};

/** "2 pizzas (Pepperoni large +15 kr) + 1 drink" for 119 kr. */
const dealBody = (p: Pizzeria, over: Record<string, unknown> = {}) => ({
  nameDa: 'Pizzamenu',
  nameEn: 'Pizza deal',
  descriptionDa: 'To pizzaer og en drik',
  priceOre: 11900,
  slots: [
    {
      nameDa: 'Vælg 2 pizzaer',
      minSelect: 2,
      maxSelect: 2,
      allowRepeat: true,
      choices: [
        { itemId: p.margherita.id },
        { itemId: p.pepperoni.id, variantId: p.large.id, supplementOre: 1500 },
      ],
    },
    { nameDa: 'Vælg en drik', choices: [{ itemId: p.cola.id }] },
  ],
  ...over,
});

interface ComboOut {
  id: string;
  version: number;
  slots: { id: string; choices: { id: string; itemId: string }[] }[];
}

async function deal(s: Shop, p: Pizzeria, over: Record<string, unknown> = {}) {
  const res = await api(s, 'post', '', dealBody(p, over));
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as ComboOut;
}

/** 2 × Margherita + Cola. */
const picks = (c: ComboOut) => [
  { slotId: c.slots[0]!.id, choiceId: c.slots[0]!.choices[0]!.id, qty: 2 },
  { slotId: c.slots[1]!.id, choiceId: c.slots[1]!.choices[0]!.id, qty: 1 },
];

const addCombo = async (c: Client, combo: ComboOut, choices = picks(combo), extra = {}) => {
  await c.call('get', '/cart');
  return c.call('post', '/cart/items', { comboId: combo.id, choices, ...extra });
};

const place = (c: Client, s: Shop, extra: Record<string, unknown> = {}) =>
  c.call(
    'post',
    '/checkouts',
    {
      groups: [
        { restaurantId: s.id, fulfilment: 'pickup', paymentMethod: 'pay_at_pickup', ...extra },
      ],
    },
    { 'Idempotency-Key': `combo-${uuidv7()}` },
  );

const publicMenu = async (s: Shop, query = '') => {
  const [r] = await infra.deps.db
    .select({ slug: restaurants.slug })
    .from(restaurants)
    .where(eq(restaurants.id, s.id));
  return request(app).get(`/api/v1/restaurants/${r!.slug}/menu${query}`);
};

// ---------- merchant ----------

describe('combos · merchant management', () => {
  it('create, read, change (slots replaced), switch off, delete; audited with menu.changed', async () => {
    const s = await shop();
    const p = await pizzeria(s);
    const created = await api(s, 'post', '', dealBody(p, { categoryId: s.dish.categoryId }));
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body).toMatchObject({
      nameDa: 'Pizzamenu',
      priceOre: 11900,
      categoryId: s.dish.categoryId,
      isAvailable: true,
      version: 1,
      slots: [
        {
          nameDa: 'Vælg 2 pizzaer',
          minSelect: 2,
          maxSelect: 2,
          allowRepeat: true,
          choices: [
            {
              itemId: p.margherita.id,
              variantId: null,
              supplementOre: 0,
              item: { nameDa: 'Margherita', declared: true, deleted: false },
            },
            {
              itemId: p.pepperoni.id,
              variantId: p.large.id,
              supplementOre: 1500,
              variant: { nameDa: 'Stor' },
            },
          ],
        },
        { nameDa: 'Vælg en drik', minSelect: 1, maxSelect: 1, allowRepeat: false },
      ],
    });
    const id = created.body.id as string;

    // Kitchen staff read the menu (menu.read) but cannot change it.
    expect((await api(s, 'get', '', undefined, 'kitchen')).body.items).toHaveLength(1);
    expect((await api(s, 'post', '', dealBody(p), 'kitchen')).status).toBe(403);
    expect((await api(s, 'get', '', undefined, 'driver')).status).toBe(403);

    const stale = await api(s, 'patch', `/${id}`, { version: 2, priceOre: 9900 });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('VERSION_CONFLICT');
    const changed = await api(s, 'patch', `/${id}`, {
      version: 1,
      priceOre: 9900,
      slots: [{ nameDa: 'Vælg en pizza', choices: [{ itemId: p.margherita.id }] }],
    });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    expect(changed.body).toMatchObject({ priceOre: 9900, version: 2 });
    expect(changed.body.slots).toHaveLength(1);
    expect(changed.body.slots[0].id).not.toBe(created.body.slots[0].id);

    const off = await api(s, 'post', `/${id}/availability`, { isAvailable: false });
    expect(off.body).toMatchObject({ isAvailable: false, version: 3 });
    expect((await api(s, 'delete', `/${id}`)).status).toBe(204);
    expect((await api(s, 'get', `/${id}`)).status).toBe(404);
    expect((await api(s, 'get')).body.items).toEqual([]);

    const audits = await infra.deps.db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.entity, 'combo'), eq(auditLogs.entityId, id)));
    expect(audits.map((a) => a.action).sort()).toEqual(
      ['combo.availability_changed', 'combo.created', 'combo.deleted', 'combo.updated'].sort(),
    );
    const events = await infra.deps.db
      .select()
      .from(outbox)
      .where(and(eq(outbox.aggregateId, s.id), eq(outbox.eventType, 'menu.changed')));
    expect(events.length).toBeGreaterThanOrEqual(4);
  });

  it('another restaurant: 404 for its combos, COMBO_INVALID for its items, categories and variants', async () => {
    const a = await shop();
    const b = await shop();
    const pa = await pizzeria(a);
    const pb = await pizzeria(b);
    const combo = await deal(a, pa);
    const cross = await request(app)
      .get(`/api/v1/merchant/restaurants/${a.id}/menu/combos/${combo.id}`)
      .set('Authorization', b.staff.owner.bearer);
    expect(cross.status).toBe(404);
    expect((await api(b, 'get', `/${combo.id}`)).status).toBe(404);
    expect((await api(b, 'patch', `/${combo.id}`, { version: 1, priceOre: 1 })).status).toBe(404);
    expect((await api(b, 'delete', `/${combo.id}`)).status).toBe(404);

    const refused = async (body: object, path: string) => {
      const res = await api(a, 'post', '', body);
      expect(res.status, JSON.stringify(res.body)).toBe(400);
      expect(res.body).toMatchObject({ code: 'COMBO_INVALID', errors: [{ path }] });
    };
    await refused(
      dealBody(pa, { slots: [{ nameDa: 'X', choices: [{ itemId: pb.margherita.id }] }] }),
      'slots.0.choices.0.itemId',
    );
    await refused(dealBody(pa, { categoryId: b.dish.categoryId }), 'categoryId');
    await refused(
      dealBody(pa, {
        slots: [{ nameDa: 'X', choices: [{ itemId: pa.margherita.id, variantId: pa.large.id }] }],
      }),
      'slots.0.choices.0.variantId',
    );
    await infra.deps.db
      .update(menuItems)
      .set({ deletedAt: new Date() })
      .where(eq(menuItems.id, pa.cola.id));
    await refused(dealBody(pa), 'slots.1.choices.0.itemId');
    expect((await api(a, 'post', '', { ...dealBody(pa), surprise: 1 })).status).toBe(400);
  });
});

// ---------- public menu ----------

describe('combos · public menu', () => {
  it('shown with derived allergens, labels and from-price; filters; hidden when a slot cannot be filled', async () => {
    const s = await shop();
    const p = await pizzeria(s);
    const before = await publicMenu(s);
    expect(Object.keys(before.body)).toEqual(['categories']); // no combos: as before
    const combo = await deal(s, p);

    const menu = await publicMenu(s);
    expect(menu.status).toBe(200);
    expect(menu.body.combos).toHaveLength(1);
    expect(menu.body.combos[0]).toMatchObject({
      id: combo.id,
      nameDa: 'Pizzamenu',
      priceOre: 11900,
      fromPriceOre: 11900, // repeat allowed: 2 × the cheapest (0 kr) supplement
      allergensDependOnChoices: true,
      dietaryFlags: [],
      categoryId: null,
    });
    expect(
      (menu.body.combos[0].allergens as { code: string; level: string }[])
        .map((a) => `${a.code}:${a.level}`)
        .sort(),
    ).toEqual(['gluten:contains', 'milk:contains']);
    expect(menu.body.combos[0].slots[0].choices[1]).toMatchObject({
      nameDa: 'Pepperoni',
      variant: { nameDa: 'Stor' },
      supplementOre: 1500,
    });

    // Filters: every possible part must pass.
    expect((await publicMenu(s, '?excludeAllergens=milk')).body.combos).toBeUndefined();
    expect((await publicMenu(s, '?excludeAllergens=eggs')).body.combos).toHaveLength(1);
    expect((await publicMenu(s, '?q=pizzamenu')).body.combos).toHaveLength(1);
    expect((await publicMenu(s, '?maxPriceOre=11899')).body.combos).toBeUndefined();

    // The only drink sold out: the combo cannot be had right now.
    await infra.deps.db
      .update(menuItems)
      .set({ soldOutUntil: new Date(Date.now() + 3600_000) })
      .where(eq(menuItems.id, p.cola.id));
    await api(s, 'post', `/${combo.id}/availability`, { isAvailable: true }); // refreshes the cache
    expect((await publicMenu(s)).body.combos).toBeUndefined();
    await infra.deps.db
      .update(menuItems)
      .set({ soldOutUntil: null })
      .where(eq(menuItems.id, p.cola.id));

    // A part without an allergen declaration hides the whole combo (⚖️ never public undeclared).
    await infra.deps.db
      .update(menuItems)
      .set({ allergensDeclaredAt: null })
      .where(eq(menuItems.id, p.pepperoni.id));
    await api(s, 'post', `/${combo.id}/availability`, { isAvailable: true });
    expect((await publicMenu(s)).body.combos).toBeUndefined();
  });
});

// ---------- cart → order → kitchen ----------

describe('combos · ordering', () => {
  it('cart line, quote, order snapshot with VAT split and allergen union, kitchen ticket, history kept', async () => {
    const s = await shop();
    const p = await pizzeria(s);
    const combo = await deal(s, p);
    const c = await customer();

    const added = await addCombo(c, combo);
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    const line = added.body.groups[0].lines[0];
    expect(line).toMatchObject({
      itemId: null,
      comboId: combo.id,
      nameDa: 'Pizzamenu',
      unitPriceOre: 11900,
      lineTotalOre: 11900,
      available: true,
      combo: {
        id: combo.id,
        priceOre: 11900,
        components: [
          { nameDa: 'Margherita', qty: 2, supplementOre: 0, slotNameDa: 'Vælg 2 pizzaer' },
          { nameDa: 'Cola', qty: 1, slotNameDa: 'Vælg en drik' },
        ],
      },
    });

    const quote = await c.call('post', '/checkouts/quote', {
      groups: [{ restaurantId: s.id, fulfilment: 'pickup' }],
    });
    expect(quote.body.groups[0]).toMatchObject({ itemsSubtotalOre: 11900, totalOre: 11900 });
    // 119 kr split by the parts' own prices: 2 × 80 kr @ 25 %, 25 kr @ 12 %.
    expect(quote.body.groups[0].vatBreakdown).toEqual([
      { rateBp: 2500, grossOre: 10292, vatOre: includedVat(10292, 2500) },
      { rateBp: 1200, grossOre: 1608, vatOre: includedVat(1608, 1200) },
    ]);

    const res = await place(c, s);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const order = res.body.orders[0];
    expect(order.items[0]).toMatchObject({
      itemId: null,
      comboId: combo.id,
      nameDa: 'Pizzamenu',
      unitPriceOre: 11900,
      combo: {
        id: combo.id,
        components: [
          { nameDa: 'Margherita', qty: 2 },
          { nameDa: 'Cola', qty: 1 },
        ],
      },
      allergens: [
        { code: 'gluten', level: 'contains' },
        { code: 'milk', level: 'contains' },
      ],
    });
    const [row] = await infra.deps.db
      .select()
      .from(orderItems)
      .where(eq(orderItems.restaurantOrderId, order.id));
    expect(row).toMatchObject({
      itemId: null,
      comboId: combo.id,
      vatRateBp: 2500,
      vatOre: includedVat(10292, 2500) + includedVat(1608, 1200),
    });
    expect(row!.combo!.vat).toEqual([
      { rateBp: 2500, grossOre: 10292 },
      { rateBp: 1200, grossOre: 1608 },
    ]);

    // The kitchen sees what goes into it, no prices.
    const ticket = await request(app)
      .get(`/api/v1/merchant/restaurants/${s.id}/kitchen/orders/${order.id}/ticket`)
      .set('Authorization', s.staff.kitchen.bearer);
    expect(ticket.status, JSON.stringify(ticket.body)).toBe(200);
    expect(ticket.body.items[0]).toMatchObject({
      name: 'Pizzamenu',
      components: [
        { slot: 'Vælg 2 pizzaer', qty: 2, name: 'Margherita' },
        { slot: 'Vælg en drik', qty: 1, name: 'Cola' },
      ],
    });
    expect(JSON.stringify(ticket.body)).not.toContain('11900');

    // Later edits and the delete never touch the order.
    await api(s, 'patch', `/${combo.id}`, {
      version: 1,
      priceOre: 5000,
      nameDa: 'Ny menu',
      slots: [{ nameDa: 'Pizza', choices: [{ itemId: p.pepperoni.id }] }],
    });
    expect((await api(s, 'delete', `/${combo.id}`)).status).toBe(204);
    const mine = await c.call('get', `/checkouts/${res.body.id}`);
    expect(mine.body.orders[0].items[0]).toMatchObject({
      nameDa: 'Pizzamenu',
      unitPriceOre: 11900,
      combo: { priceOre: 11900, components: [{ nameDa: 'Margherita' }, { nameDa: 'Cola' }] },
    });
    expect((await orderRow(order.id)).totalOre).toBe(11900);
  });

  it('wrong picks are refused when adding; a part sold out later blocks checkout', async () => {
    const s = await shop();
    const p = await pizzeria(s);
    const combo = await deal(s, p);
    const c = await customer();
    const [pizzas, drink] = picks(combo);

    const tooFew = await addCombo(c, combo, [{ ...pizzas!, qty: 1 }, drink!]);
    expect(tooFew.status).toBe(400);
    expect(tooFew.body).toMatchObject({
      code: 'COMBO_CHOICE_INVALID',
      reason: 'SLOT_MIN',
      slotId: pizzas!.slotId,
    });
    const foreign = await addCombo(c, combo, [pizzas!, { ...drink!, choiceId: pizzas!.choiceId }]);
    expect(foreign.body).toMatchObject({ code: 'COMBO_CHOICE_INVALID', reason: 'CHOICE_REMOVED' });
    expect(
      (await c.call('post', '/cart/items', { comboId: uuidv7(), choices: [] })).body.code,
    ).toBe('COMBO_NOT_FOUND');

    expect((await addCombo(c, combo)).status).toBe(201);
    // The same parts in another order: the same line, qty 2.
    const again = await addCombo(c, combo, [drink!, pizzas!]);
    expect(again.body.groups[0].lines).toHaveLength(1);
    expect(again.body.groups[0].lines[0]).toMatchObject({ qty: 2, lineTotalOre: 23800 });
    await infra.deps.db
      .update(menuItems)
      .set({ soldOutUntil: new Date(Date.now() + 3600_000) })
      .where(eq(menuItems.id, p.cola.id));
    const cart = await c.call('get', '/cart');
    expect(cart.body.groups[0].lines[0]).toMatchObject({
      available: false,
      combo: { id: combo.id },
    });
    expect(cart.body.groups[0].issues).toContainEqual(
      expect.objectContaining({
        code: 'ITEM_UNAVAILABLE',
        reason: 'SOLD_OUT',
        groupId: drink!.slotId,
      }),
    );
    const res = await place(c, s);
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('CHECKOUT_INVALID');
  });

  it('a coupon counts the combo price; reorder puts the same combo back; reports list it', async () => {
    const s = await shop();
    const p = await pizzeria(s);
    const combo = await deal(s, p);
    await infra.deps.db
      .insert(coupons)
      .values({ restaurantId: s.id, code: 'MENU10', type: 'percent', percent: 10 });
    const c = await customer();
    await addCombo(c, combo);
    const res = await place(c, s, { couponCode: 'MENU10' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const orderId = res.body.orders[0].id as string;
    expect(await orderRow(orderId)).toMatchObject({
      itemsSubtotalOre: 11900,
      discountOre: 1190,
      totalOre: 10710,
    });

    // Complete it, then order it again.
    const step = async (path: string, role: Role, body: object) => {
      const r = await s.api('post', `/${orderId}${path}`, role as never, body);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
    };
    await step('/accept', 'kitchen', { prepMinutes: 10, version: 1 });
    await fx.markReady(s, orderId);
    await step('/mark-paid', 'cashier', { method: 'cash', amountOre: 10710 });
    await step('/status', 'cashier', {
      to: 'picked_up',
      version: (await orderRow(orderId)).version,
    });

    const reorder = await c.call('post', `/orders/${orderId}/reorder`, {});
    expect(reorder.status, JSON.stringify(reorder.body)).toBe(200);
    expect(reorder.body.reorder).toEqual({ added: 1, skipped: [] });
    expect(reorder.body.groups[0].lines[0]).toMatchObject({
      comboId: combo.id,
      unitPriceOre: 11900,
    });

    const report = await request(app)
      .get(`/api/v1/merchant/restaurants/${s.id}/reports/items`)
      .set('Authorization', s.staff.manager.bearer);
    expect(report.status, JSON.stringify(report.body)).toBe(200);
    expect(report.body.items).toContainEqual(
      expect.objectContaining({
        itemId: combo.id,
        kind: 'combo',
        name: 'Pizzamenu',
        qty: 1,
        revenueOre: 11900,
      }),
    );

    // Deleted since: reorder reports it, the cart is unchanged.
    await api(s, 'delete', `/${combo.id}`);
    const later = await c.call('post', `/orders/${orderId}/reorder`, {});
    expect(later.body.reorder.skipped).toEqual([
      expect.objectContaining({
        comboId: combo.id,
        itemId: null,
        name: 'Pizzamenu',
        code: 'COMBO_NOT_FOUND',
      }),
    ]);
  });

  it('a category in use cannot be hard-deleted under a combo; deleting the restaurant cascades', async () => {
    const s = await shop();
    const p = await pizzeria(s);
    const [cat] = await infra.deps.db
      .insert(menuCategories)
      .values({ restaurantId: s.id, nameDa: 'Menuer' })
      .returning();
    await deal(s, p, { categoryId: cat!.id });
    // Hard deletes are not part of the API; the database keeps the tenant link consistent.
    await expect(
      infra.deps.db.delete(menuCategories).where(eq(menuCategories.id, cat!.id)),
    ).rejects.toThrow();
    // NO ACTION (checked at the end of the statement): the cascade removes both.
    await infra.deps.db.delete(restaurants).where(eq(restaurants.id, s.id));
    expect(
      await infra.deps.db.select().from(combosTable).where(eq(combosTable.restaurantId, s.id)),
    ).toEqual([]);
  });
});

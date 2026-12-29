import { randomInt } from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import type { Express } from 'express';
import request from 'supertest';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { auditLogs } from '../../src/models/audit.js';
import { menuCategories, menuItems, menuImports } from '../../src/models/menu.js';
import { merchants, restaurants, type StaffRole } from '../../src/models/merchants.js';
import { posDevices } from '../../src/models/onboarding.js';
import { outbox } from '../../src/models/platform.js';
import { users } from '../../src/models/users.js';
import { createAccessService } from '../../src/services/access.service.js';
import {
  createMembershipService,
  type MembershipService,
} from '../../src/services/membership.service.js';
import { createTokenService } from '../../src/services/token.service.js';
import { toCopenhagenParts } from '../../src/utils/time.js';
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

// ---------- fixtures ----------

let seq = 0;

async function createUser(label: string) {
  const [user] = await infra.deps.db
    .insert(users)
    .values({ email: `${label}-${Date.now()}-${seq++}@example.dk`, firstName: label })
    .returning();
  return user!;
}

const bearer = async (userId: string, admin?: 'sales' | 'support') =>
  `Bearer ${await tokens.signAccess({
    userId,
    sessionId: uuidv7(),
    mfa: !!admin,
    ...(admin ? { adminRole: admin } : {}),
  })}`;

async function fixture(name: string) {
  const [merchant] = await infra.deps.db
    .insert(merchants)
    .values({
      legalName: `${name} ApS`,
      cvr: String(randomInt(10_000_000, 99_999_999)),
      status: 'verified',
    })
    .returning();
  await infra.deps.db.insert(posDevices).values({
    merchantId: merchant!.id,
    provider: 'default',
    serialNo: `SN-MENU-${seq++}`,
    invoiceNo: 'I',
    status: 'verified',
    matchResult: 'match',
  });
  const [r] = await infra.deps.db
    .insert(restaurants)
    .values({ merchantId: merchant!.id, name, slug: `menu-${seq++}` })
    .returning();
  const owner = await createUser(`${name}-owner`);
  await memberships.addMember({ merchantId: merchant!.id, userId: owner.id, isOwner: true });
  const staff = {} as Record<StaffRole, string>;
  for (const role of ['manager', 'cashier', 'kitchen', 'driver'] as const) {
    const user = await createUser(`${name}-${role}`);
    await memberships.addMember({
      merchantId: merchant!.id,
      userId: user.id,
      roles: [{ restaurantId: r!.id, role }],
    });
    staff[role] = await bearer(user.id);
  }
  const base = `/api/v1/merchant/restaurants/${r!.id}/menu`;
  const api = (
    method: 'get' | 'post' | 'patch' | 'put' | 'delete',
    path: string,
    auth?: string,
  ) => {
    const agent = request(app);
    return agent[method](`${base}${path}`).set('Authorization', auth ?? staff.manager);
  };
  return { restaurant: r!, owner: await bearer(owner.id), staff, base, api };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

const goLive = (f: Fixture) =>
  infra.deps.db
    .update(restaurants)
    .set({ status: 'live' })
    .where(eq(restaurants.id, f.restaurant.id));
const publicMenu = (f: Fixture) =>
  request(app).get(`/api/v1/restaurants/${f.restaurant.slug}/menu`);
const publicItems = async (f: Fixture) =>
  (await publicMenu(f)).body.categories.flatMap((c: { items: { nameDa: string }[] }) =>
    c.items.map((i) => i.nameDa),
  ) as string[];

const kr = (n: number) => n * 100;

/** A real pizzeria: sizes, toppings (0–5, +10 kr), a required dressing choice. */
async function pizzeria(f: Fixture) {
  const pizza = (await f.api('post', '/categories').send({ nameDa: 'Pizza', nameEn: 'Pizza' }))
    .body;
  const toppings = (
    await f.api('post', '/modifier-groups').send({
      code: 'toppings',
      nameDa: 'Ekstra fyld',
      minSelect: 0,
      maxSelect: 5,
      options: ['Skinke', 'Pepperoni', 'Champignon', 'Oliven', 'Ananas', 'Jalapeño'].map(
        (nameDa) => ({
          nameDa,
          priceDeltaOre: kr(10),
        }),
      ),
    })
  ).body;
  const dressing = (
    await f.api('post', '/modifier-groups').send({
      nameDa: 'Vælg dressing',
      minSelect: 1,
      maxSelect: 1,
      options: [
        { nameDa: 'Hvidløg' },
        { nameDa: 'Chili' },
        { nameDa: 'Uden dressing', priceDeltaOre: 0 },
      ],
    })
  ).body;
  const margherita = await f.api('post', '/items').send({
    categoryId: pizza.id,
    sku: 'P1',
    nameDa: 'Margherita',
    descriptionDa: 'Tomat, mozzarella, basilikum',
    basePriceOre: kr(79),
    dietaryFlags: ['vegetarian'],
    variants: [
      { nameDa: 'Lille', priceOre: kr(79) },
      { nameDa: 'Stor', priceOre: kr(99), isDefault: true },
      { nameDa: 'Familie', priceOre: kr(189) },
    ],
    modifierGroupIds: [toppings.id, dressing.id],
    allergens: {
      items: [
        { code: 'gluten', level: 'contains' },
        { code: 'milk', level: 'contains' },
      ],
    },
  });
  return { pizza, toppings, dressing, margherita };
}

// ---------- tests ----------

describe('building menus', () => {
  it('models a pizzeria with sizes, toppings and a required choice', async () => {
    const f = await fixture('Pizzeria Napoli');
    const { pizza, toppings, dressing, margherita } = await pizzeria(f);
    expect(toppings).toMatchObject({
      minSelect: 0,
      maxSelect: 5,
      required: false,
      affectedItemCount: 0,
    });
    expect(dressing.required).toBe(true);
    expect(margherita.status).toBe(201);
    expect(margherita.body).toMatchObject({
      sku: 'P1',
      priceOre: kr(99),
      allergensDeclared: true,
      visibleToCustomers: true,
      issues: [],
      modifierGroupIds: [toppings.id, dressing.id],
    });
    expect(
      margherita.body.variants.map((v: { nameDa: string; isDefault: boolean }) => [
        v.nameDa,
        v.isDefault,
      ]),
    ).toEqual([
      ['Lille', false],
      ['Stor', true],
      ['Familie', false],
    ]);

    // An item without an allergen declaration is saved but kept off the public menu.
    const undeclared = await f
      .api('post', '/items')
      .send({ categoryId: pizza.id, nameDa: 'Hawaii', basePriceOre: kr(89) });
    expect(undeclared.body).toMatchObject({
      allergensDeclared: false,
      visibleToCustomers: false,
      issues: ['ALLERGENS_NOT_DECLARED'],
    });

    const tree = (await f.api('get', '', f.staff.kitchen)).body;
    expect(tree.categories[0].items.map((i: { nameDa: string }) => i.nameDa)).toEqual([
      'Margherita',
      'Hawaii',
    ]);
    expect(
      tree.modifierGroups.find((g: { id: string }) => g.id === toppings.id).affectedItemCount,
    ).toBe(1);
  });

  it('models an Indian menu: spice level as a required group, sides as optional extras', async () => {
    const f = await fixture('Taj Mahal');
    const curries = (await f.api('post', '/categories').send({ nameDa: 'Karryretter' })).body;
    const spice = (
      await f.api('post', '/modifier-groups').send({
        nameDa: 'Styrke',
        minSelect: 1,
        maxSelect: 1,
        options: [
          { nameDa: 'Mild' },
          { nameDa: 'Medium' },
          { nameDa: 'Stærk' },
          { nameDa: 'Ekstra stærk' },
        ],
      })
    ).body;
    const sides = (
      await f.api('post', '/modifier-groups').send({
        nameDa: 'Tilbehør',
        minSelect: 0,
        maxSelect: 3,
        options: [
          { nameDa: 'Naan', priceDeltaOre: kr(25) },
          { nameDa: 'Garlic naan', priceDeltaOre: kr(30) },
          { nameDa: 'Ris', priceDeltaOre: kr(20) },
          { nameDa: 'Uden ris', priceDeltaOre: -kr(10) },
        ],
      })
    ).body;
    const item = await f.api('post', '/items').send({
      categoryId: curries.id,
      nameDa: 'Chicken Tikka Masala',
      basePriceOre: kr(139),
      dietaryFlags: ['spicy_2', 'halal'],
      modifierGroupIds: [spice.id, sides.id],
      allergens: {
        items: [
          { code: 'milk', level: 'contains' },
          { code: 'nuts', level: 'may_contain' },
        ],
      },
    });
    expect(item.body).toMatchObject({
      priceOre: kr(139),
      visibleToCustomers: true,
      dietaryFlags: ['spicy_2', 'halal'],
    });
    expect(
      (
        await f.api('post', '/items').send({
          categoryId: curries.id,
          nameDa: 'X',
          basePriceOre: 1,
          dietaryFlags: ['spicy_1', 'spicy_3'],
        })
      ).body.code,
    ).toBe('VALIDATION_FAILED');
  });
});

describe('rules', () => {
  it('modifier rules (min/max/required) are enforced', async () => {
    const f = await fixture('Rule Grill');
    const create = (body: object) => f.api('post', '/modifier-groups').send(body);
    expect(
      (
        await create({
          nameDa: 'X',
          minSelect: 2,
          maxSelect: 1,
          options: [{ nameDa: 'a' }, { nameDa: 'b' }],
        })
      ).body.code,
    ).toBe('MODIFIER_RULE_INVALID');
    expect(
      (
        await create({
          nameDa: 'X',
          minSelect: 3,
          maxSelect: 3,
          options: [{ nameDa: 'a' }, { nameDa: 'b' }],
        })
      ).body.code,
    ).toBe('MODIFIER_RULE_INVALID');
    expect(
      (await create({ nameDa: 'X', minSelect: 0, maxSelect: 0, options: [{ nameDa: 'a' }] })).body
        .code,
    ).toBe('VALIDATION_FAILED');
    expect((await create({ nameDa: 'X', minSelect: 0, maxSelect: 1, options: [] })).body.code).toBe(
      'VALIDATION_FAILED',
    );

    const g = (
      await create({
        code: 'sauce',
        nameDa: 'Sauce',
        minSelect: 1,
        maxSelect: 2,
        options: [{ nameDa: 'a' }, { nameDa: 'b' }],
      })
    ).body;
    expect(
      (
        await create({
          code: 'sauce',
          nameDa: 'Dup',
          minSelect: 0,
          maxSelect: 1,
          options: [{ nameDa: 'a' }],
        })
      ).body.code,
    ).toBe('CODE_TAKEN');
    expect(
      (await f.api('patch', `/modifier-groups/${g.id}`).send({ minSelect: 3, maxSelect: 3 })).body
        .code,
    ).toBe('MODIFIER_RULE_INVALID');
    expect(
      (await f.api('patch', `/modifier-groups/${g.id}`).send({ maxSelect: 0 })).body.code,
    ).toBe('VALIDATION_FAILED');

    // Deleting options below minSelect / to zero is refused.
    await f.api('patch', `/modifier-groups/${g.id}`).send({ minSelect: 2 });
    expect(
      (await f.api('delete', `/modifier-groups/${g.id}/options/${g.options[0].id}`)).body.code,
    ).toBe('MODIFIER_RULE_INVALID');
    const c = (
      await f
        .api('post', `/modifier-groups/${g.id}/options`)
        .send({ nameDa: 'c', priceDeltaOre: 500 })
    ).body;
    expect((await f.api('delete', `/modifier-groups/${g.id}/options/${c.id}`)).status).toBe(204);

    // Editing a shared group reports how many items it affects.
    const cat = (await f.api('post', '/categories').send({ nameDa: 'Burgere' })).body;
    for (const nameDa of ['A', 'B', 'C']) {
      await f
        .api('post', '/items')
        .send({ categoryId: cat.id, nameDa, basePriceOre: 100, modifierGroupIds: [g.id] });
    }
    const updated = await f.api('patch', `/modifier-groups/${g.id}`).send({ nameDa: 'Dressing' });
    expect(updated.body).toMatchObject({ nameDa: 'Dressing', affectedItemCount: 3 });
    const deleted = await f.api('delete', `/modifier-groups/${g.id}`);
    expect(deleted.body).toEqual({ deleted: true, affectedItemCount: 3 });
    const tree = (await f.api('get', '')).body;
    expect(
      tree.categories[0].items.every(
        (i: { modifierGroupIds: string[] }) => i.modifierGroupIds.length === 0,
      ),
    ).toBe(true);
  });

  it('exactly one default variant', async () => {
    const f = await fixture('Variant Cafe');
    const cat = (await f.api('post', '/categories').send({ nameDa: 'Kaffe' })).body;
    expect(
      (
        await f.api('post', '/items').send({
          categoryId: cat.id,
          nameDa: 'Latte',
          basePriceOre: 4000,
          variants: [
            { nameDa: 'S', priceOre: 4000, isDefault: true },
            { nameDa: 'L', priceOre: 5000, isDefault: true },
          ],
        })
      ).body.code,
    ).toBe('VARIANT_DEFAULT_REQUIRED');

    const item = (
      await f
        .api('post', '/items')
        .send({ categoryId: cat.id, nameDa: 'Latte', basePriceOre: 4000 })
    ).body;
    const vpath = `/items/${item.id}/variants`;
    const small = (await f.api('post', vpath).send({ nameDa: 'Lille', priceOre: 3500 })).body;
    expect(small.isDefault).toBe(true); // first variant
    const large = (await f.api('post', vpath).send({ nameDa: 'Stor', priceOre: 4500 })).body;
    expect(large.isDefault).toBe(false);
    expect(
      (await f.api('patch', `${vpath}/${small.id}`).send({ isDefault: false })).body.code,
    ).toBe('VARIANT_DEFAULT_REQUIRED');
    expect((await f.api('delete', `${vpath}/${small.id}`)).body.code).toBe(
      'VARIANT_DEFAULT_REQUIRED',
    );
    expect(
      (await f.api('patch', `${vpath}/${large.id}`).send({ isDefault: true })).body.isDefault,
    ).toBe(true);
    const after = (await f.api('get', '')).body.categories[0].items[0];
    expect(after.variants.map((v: { isDefault: boolean }) => v.isDefault)).toEqual([false, true]);
    expect(after.priceOre).toBe(4500);
    expect((await f.api('delete', `${vpath}/${small.id}`)).status).toBe(204);
    expect((await f.api('delete', `${vpath}/${large.id}`)).status).toBe(204); // last one may go
  });

  it('⚖️ allergens must be declared explicitly; empty needs confirmation', async () => {
    const f = await fixture('Allergen Deli');
    const cat = (await f.api('post', '/categories').send({ nameDa: 'Sandwich' })).body;
    const item = (
      await f
        .api('post', '/items')
        .send({ categoryId: cat.id, nameDa: 'Salat', basePriceOre: 5000 })
    ).body;
    const put = (body: object) => f.api('put', `/items/${item.id}/allergens`).send(body);
    expect((await put({ items: [] })).body.code).toBe('ALLERGENS_NOT_DECLARED');
    expect(
      (await put({ items: [{ code: 'milk', level: 'contains' }], confirmedNone: true })).body.code,
    ).toBe('ALLERGENS_NOT_DECLARED');
    expect((await put({ items: [{ code: 'shellfish', level: 'contains' }] })).body.code).toBe(
      'VALIDATION_FAILED',
    );
    const none = await put({ items: [], confirmedNone: true });
    expect(none.body).toMatchObject({
      allergensDeclared: true,
      allergens: [],
      visibleToCustomers: true,
    });
    const some = await put({ items: [{ code: 'sesame', level: 'may_contain' }] });
    expect(some.body.allergens).toEqual([{ code: 'sesame', level: 'may_contain' }]);
  });

  it('categories, ordering, soft delete and SKUs', async () => {
    const f = await fixture('Order Sushi');
    const a = (await f.api('post', '/categories').send({ nameDa: 'Maki' })).body;
    const b = (
      await f
        .api('post', '/categories')
        .send({ nameDa: 'Nigiri', availableWindow: { from: '11:00', until: '15:00' } })
    ).body;
    expect(b.availableWindow).toEqual({ from: '11:00', until: '15:00' });
    expect((await f.api('put', '/categories/order').send({ ids: [b.id] })).body.code).toBe(
      'ORDER_MISMATCH',
    );
    expect((await f.api('put', '/categories/order').send({ ids: [b.id, a.id] })).status).toBe(204);
    expect(
      (await f.api('get', '')).body.categories.map((c: { nameDa: string }) => c.nameDa),
    ).toEqual(['Nigiri', 'Maki']);

    const i1 = (
      await f
        .api('post', '/items')
        .send({ categoryId: a.id, sku: 'M1', nameDa: 'Laks', basePriceOre: 100 })
    ).body;
    const i2 = (
      await f.api('post', '/items').send({ categoryId: a.id, nameDa: 'Tun', basePriceOre: 100 })
    ).body;
    expect(
      (
        await f
          .api('post', '/items')
          .send({ categoryId: a.id, sku: 'M1', nameDa: 'Dup', basePriceOre: 1 })
      ).body.code,
    ).toBe('SKU_TAKEN');
    expect(
      (await f.api('put', `/categories/${a.id}/items/order`).send({ ids: [i2.id, i1.id] })).status,
    ).toBe(204);
    expect((await f.api('delete', `/categories/${a.id}`)).body.code).toBe('CATEGORY_NOT_EMPTY');
    expect(
      (await f.api('post', '/items').send({ categoryId: uuidv7(), nameDa: 'X', basePriceOre: 1 }))
        .body.code,
    ).toBe('CATEGORY_NOT_FOUND');

    // Soft delete frees the SKU; the row stays for order history.
    expect((await f.api('delete', `/items/${i1.id}`)).status).toBe(204);
    expect((await f.api('patch', `/items/${i1.id}`).send({ nameDa: 'Ghost' })).status).toBe(404);
    expect(
      (
        await f
          .api('post', '/items')
          .send({ categoryId: a.id, sku: 'M1', nameDa: 'Laks 2', basePriceOre: 100 })
      ).status,
    ).toBe(201);
    const [deletedRow] = await infra.deps.db
      .select()
      .from(menuItems)
      .where(eq(menuItems.id, i1.id));
    expect(deletedRow!.deletedAt).not.toBeNull();
  });
});

describe('permissions and tenancy', () => {
  it('managers edit; cashier and kitchen only change availability; drivers see nothing', async () => {
    const f = await fixture('Perm Kebab');
    const { pizza, dressing, margherita } = await pizzeria(f);
    const item = margherita.body.id as string;
    for (const role of ['cashier', 'kitchen', 'driver'] as const) {
      expect(
        (
          await f
            .api('post', '/items', f.staff[role])
            .send({ categoryId: pizza.id, nameDa: 'X', basePriceOre: 1 })
        ).status,
      ).toBe(403);
      expect(
        (await f.api('patch', `/items/${item}`, f.staff[role]).send({ basePriceOre: 1 })).status,
      ).toBe(403);
    }
    expect((await f.api('get', '', f.staff.driver)).status).toBe(403);
    expect(
      (
        await f
          .api('patch', `/items/${item}/availability`, f.staff.driver)
          .send({ isAvailable: false })
      ).status,
    ).toBe(403);

    const soldOut = await f
      .api('patch', `/items/${item}/availability`, f.staff.kitchen)
      .send({ soldOutUntil: 'today' });
    expect(soldOut.body.issues).toEqual(['SOLD_OUT']);
    const back = await f
      .api('patch', `/items/${item}/availability`, f.staff.cashier)
      .send({ soldOutUntil: null });
    expect(back.body.soldOutUntil).toBeNull();
    const opt = dressing.options[0].id;
    expect(
      (
        await f
          .api('patch', `/modifier-options/${opt}/availability`, f.staff.kitchen)
          .send({ isAvailable: false })
      ).body.isAvailable,
    ).toBe(false);
    expect(
      (
        await f
          .api('patch', `/items/${item}/availability`, f.staff.cashier)
          .send({ soldOutUntil: new Date(Date.now() - 1000).toISOString() })
      ).body.code,
    ).toBe('INVALID_SOLD_OUT_UNTIL');
  });

  it('ids of another restaurant are 404 or rejected, and the database refuses cross links', async () => {
    const a = await fixture('Tenant A');
    const b = await fixture('Tenant B');
    const { pizza, toppings, margherita } = await pizzeria(a);
    expect(
      (await b.api('patch', `/items/${margherita.body.id}`, b.owner).send({ basePriceOre: 1 }))
        .status,
    ).toBe(404);
    expect((await b.api('delete', `/categories/${pizza.id}`, b.owner)).status).toBe(404);
    expect(
      (await b.api('patch', `/modifier-groups/${toppings.id}`, b.owner).send({ nameDa: 'x' }))
        .status,
    ).toBe(404);
    expect(
      (
        await b
          .api('patch', `/modifier-options/${toppings.options[0].id}/availability`, b.owner)
          .send({ isAvailable: false })
      ).status,
    ).toBe(404);
    const bCat = (await b.api('post', '/categories', b.owner).send({ nameDa: 'B' })).body;
    expect(
      (
        await b
          .api('post', '/items', b.owner)
          .send({ categoryId: pizza.id, nameDa: 'x', basePriceOre: 1 })
      ).body.code,
    ).toBe('CATEGORY_NOT_FOUND');
    expect(
      (
        await b.api('post', '/items', b.owner).send({
          categoryId: bCat.id,
          nameDa: 'x',
          basePriceOre: 1,
          modifierGroupIds: [toppings.id],
        })
      ).body.code,
    ).toBe('MODIFIER_GROUP_NOT_FOUND');
    // Composite foreign keys: an item of B in A's category cannot be stored at all.
    await expect(
      infra.deps.db.insert(menuItems).values({
        restaurantId: b.restaurant.id,
        categoryId: pizza.id,
        nameDa: 'x',
        basePriceOre: 1,
      }),
    ).rejects.toThrow();
  });

  it('price changes are audited and emit menu.changed', async () => {
    const f = await fixture('Audit Pasta');
    const { margherita } = await pizzeria(f);
    await f.api('patch', `/items/${margherita.body.id}`).send({ basePriceOre: kr(85) });
    const [log] = await infra.deps.db
      .select()
      .from(auditLogs)
      .where(
        and(eq(auditLogs.entityId, margherita.body.id), eq(auditLogs.action, 'menu.item_updated')),
      );
    expect(log!.before).toEqual({ basePriceOre: kr(79) });
    expect(log!.after).toEqual({ basePriceOre: kr(85) });
    const events = await infra.deps.db
      .select()
      .from(outbox)
      .where(and(eq(outbox.aggregateId, f.restaurant.id), eq(outbox.eventType, 'menu.changed')));
    expect(events.length).toBeGreaterThan(3);
    expect(events[0]!.payload).toMatchObject({
      restaurantId: f.restaurant.id,
      slug: f.restaurant.slug,
    });
  });
});

describe('public menu', () => {
  it('shows only published, available, in-window items; cached but fresh after changes', async () => {
    const f = await fixture('Public Pizza');
    const { pizza, dressing, margherita } = await pizzeria(f);
    expect((await publicMenu(f)).status).toBe(404); // draft
    await goLive(f);

    const res = await publicMenu(f);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('public, max-age=15');
    const m = res.body.categories[0].items[0];
    expect(m).toMatchObject({ nameDa: 'Margherita', priceOre: kr(99) });
    expect(m.allergens).toEqual([
      {
        code: 'gluten',
        level: 'contains',
        nameDa: 'Glutenholdige kornprodukter',
        nameEn: 'Cereals containing gluten',
      },
      {
        code: 'milk',
        level: 'contains',
        nameDa: 'Mælk (herunder laktose)',
        nameEn: 'Milk (including lactose)',
      },
    ]);
    expect(m.modifierGroups.map((g: { nameDa: string }) => g.nameDa)).toEqual([
      'Ekstra fyld',
      'Vælg dressing',
    ]);
    for (const key of ['sku', 'vatRateBp', 'isAvailable', 'soldOutUntil', 'issues'])
      expect(m).not.toHaveProperty(key);

    // Fresh after a change (cache version bump), not after the TTL.
    await f.api('patch', `/items/${margherita.body.id}`).send({ nameDa: 'Margherita Speciale' });
    expect(await publicItems(f)).toEqual(['Margherita Speciale']);

    // Undeclared, unavailable and sold-out items are hidden.
    const add = async (nameDa: string, extra: object = {}) =>
      (
        await f
          .api('post', '/items')
          .send({ categoryId: pizza.id, nameDa, basePriceOre: kr(50), ...extra })
      ).body;
    await add('Uden allergener');
    const off = await add('Slukket', { allergens: { items: [], confirmedNone: true } });
    await f.api('patch', `/items/${off.id}/availability`).send({ isAvailable: false });
    const sold = await add('Udsolgt', { allergens: { items: [], confirmedNone: true } });
    await f.api('patch', `/items/${sold.id}/availability`).send({ soldOutUntil: 'today' });
    await add('Synlig', { allergens: { items: [], confirmedNone: true } });
    expect(await publicItems(f)).toEqual(['Margherita Speciale', 'Synlig']);

    // An expired sold-out mark counts as available right away (lazy check).
    await infra.deps.db
      .update(menuItems)
      .set({ soldOutUntil: new Date(Date.now() - 1000) })
      .where(eq(menuItems.id, sold.id));
    await f.api('patch', `/items/${off.id}`).send({ nameEn: 'Off' }); // any change bumps the cache
    expect(await publicItems(f)).toContain('Udsolgt');

    // A required group with no available option makes the item unorderable → hidden.
    for (const o of dressing.options) {
      await f.api('patch', `/modifier-options/${o.id}/availability`).send({ isAvailable: false });
    }
    expect(await publicItems(f)).not.toContain('Margherita Speciale');

    // Time windows (Copenhagen time): a window that is open now, and one that is not.
    const now = toCopenhagenParts(new Date());
    const hh = (offsetH: number) => `${String((now.hour + offsetH + 24) % 24).padStart(2, '0')}:00`;
    const open = (
      await f
        .api('post', '/categories')
        .send({ nameDa: 'Nu', availableWindow: { from: hh(-1), until: hh(2) } })
    ).body;
    const closed = (
      await f
        .api('post', '/categories')
        .send({ nameDa: 'Senere', availableWindow: { from: hh(3), until: hh(5) } })
    ).body;
    await f.api('post', '/items').send({
      categoryId: open.id,
      nameDa: 'Frokost',
      basePriceOre: 1,
      allergens: { items: [], confirmedNone: true },
    });
    await f.api('post', '/items').send({
      categoryId: closed.id,
      nameDa: 'Natmad',
      basePriceOre: 1,
      allergens: { items: [], confirmedNone: true },
    });
    const names = await publicItems(f);
    expect(names).toContain('Frokost');
    expect(names).not.toContain('Natmad');
    const nowCategory = (await publicMenu(f)).body.categories.find(
      (c: { nameDa: string }) => c.nameDa === 'Nu',
    );
    expect(nowCategory.availableWindow).toEqual({ from: hh(-1), until: hh(2) });
  });

  it('feeds the NO_MENU_ITEMS go-live check, and lists allergens', async () => {
    const f = await fixture('Check Thai');
    const check = async () =>
      (
        await request(app)
          .get(`/api/v1/merchant/restaurants/${f.restaurant.id}/go-live-check`)
          .set('Authorization', f.owner)
      ).body.blockers;
    expect(await check()).toContain('NO_MENU_ITEMS');
    const cat = (await f.api('post', '/categories').send({ nameDa: 'Wok' })).body;
    const item = (
      await f
        .api('post', '/items')
        .send({ categoryId: cat.id, nameDa: 'Pad Thai', basePriceOre: kr(119) })
    ).body;
    expect(await check()).toContain('NO_MENU_ITEMS'); // allergens not declared yet
    await f
      .api('put', `/items/${item.id}/allergens`)
      .send({ items: [{ code: 'peanuts', level: 'contains' }] });
    expect(await check()).not.toContain('NO_MENU_ITEMS');

    const allergens = await request(app).get('/api/v1/allergens');
    expect(allergens.body.items).toHaveLength(14);
    expect(allergens.body.items[0]).toEqual({
      code: 'gluten',
      nameDa: 'Glutenholdige kornprodukter',
      nameEn: 'Cereals containing gluten',
    });
  });
});

describe('public menu · F26 filters', () => {
  type PubItem = { nameDa: string; fromPriceOre?: number; allergens: { code: string }[] };
  type PubCategory = { nameDa: string; items: PubItem[] };
  const menuWith = (f: Fixture, query: Record<string, string>) =>
    request(app).get(`/api/v1/restaurants/${f.restaurant.slug}/menu`).query(query);
  const namesOf = (res: request.Response) =>
    (res.body.categories as PubCategory[]).flatMap((c) => c.items.map((i) => i.nameDa));

  /** A Danish menu with declared allergens, dietary labels and variants, plus hidden items. */
  async function danishMenu() {
    const f = await fixture('Filter Kro');
    const retter = (await f.api('post', '/categories').send({ nameDa: 'Retter' })).body;
    const drikke = (await f.api('post', '/categories').send({ nameDa: 'Drikke' })).body;
    const none = { items: [], confirmedNone: true };
    const add = async (body: object) => {
      const res = await f.api('post', '/items').send(body);
      expect(res.status).toBe(201);
      return res.body as { id: string };
    };
    await add({
      categoryId: retter.id,
      nameDa: 'Rødgrød med fløde',
      nameEn: 'Red berry pudding with cream',
      basePriceOre: kr(45),
      dietaryFlags: ['vegetarian'],
      allergens: { items: [{ code: 'milk', level: 'contains' }] },
    });
    await add({
      categoryId: retter.id,
      nameDa: 'Smørrebrød',
      nameEn: 'Open sandwich',
      descriptionDa: 'Rugbrød med ÆG og karse',
      basePriceOre: kr(65),
      allergens: {
        items: [
          { code: 'gluten', level: 'contains' },
          { code: 'eggs', level: 'may_contain' },
        ],
      },
    });
    await add({
      categoryId: retter.id,
      nameDa: 'Falafel',
      nameEn: 'Falafel wrap',
      descriptionDa: 'Kikærter og tahin',
      basePriceOre: kr(90),
      dietaryFlags: ['vegetarian', 'vegan'],
      variants: [
        { nameDa: 'Lille', priceOre: kr(55) },
        { nameDa: 'Stor', priceOre: kr(85), isDefault: true },
      ],
      allergens: { items: [{ code: 'sesame', level: 'may_contain' }] },
    });
    await add({
      categoryId: retter.id,
      nameDa: 'Grøn salat',
      basePriceOre: kr(70),
      dietaryFlags: ['vegetarian', 'vegan', 'gluten_free'],
      allergens: none,
    });
    await add({
      categoryId: drikke.id,
      nameDa: 'Vand',
      nameEn: 'Water',
      basePriceOre: kr(20),
      dietaryFlags: ['vegan'],
      allergens: none,
    });
    // Hidden whatever the filter: undeclared, switched off, sold out.
    await add({
      categoryId: retter.id,
      nameDa: 'Vegansk hemmelighed',
      basePriceOre: kr(10),
      dietaryFlags: ['vegan'],
    });
    const off = await add({
      categoryId: retter.id,
      nameDa: 'Vegansk slukket',
      basePriceOre: kr(10),
      dietaryFlags: ['vegan'],
      allergens: none,
    });
    await f.api('patch', `/items/${off.id}/availability`).send({ isAvailable: false });
    const sold = await add({
      categoryId: retter.id,
      nameDa: 'Vegansk udsolgt',
      basePriceOre: kr(10),
      dietaryFlags: ['vegan'],
      allergens: none,
    });
    await f.api('patch', `/items/${sold.id}/availability`).send({ soldOutUntil: 'today' });
    await goLive(f);
    return f;
  }

  it('text search: da and en names, descriptions, æ/ø/å, any case; empty categories go', async () => {
    const f = await danishMenu();
    const cases: [string, string[]][] = [
      ['RØDGRØD', ['Rødgrød med fløde']],
      ['open sandwich', ['Smørrebrød']],
      ['æg', ['Smørrebrød']],
      ['kikærter', ['Falafel']],
      ['grøn', ['Grøn salat']],
      ['roedgroed', []],
    ];
    for (const [q, expected] of cases) {
      const res = await menuWith(f, { q });
      expect(res.status, q).toBe(200);
      expect(namesOf(res), q).toEqual(expected);
    }
    const water = await menuWith(f, { q: 'water' });
    expect((water.body.categories as PubCategory[]).map((c) => c.nameDa)).toEqual(['Drikke']);
    expect(water.body.categories[0].items[0].fromPriceOre).toBe(kr(20));
    expect(water.body).not.toHaveProperty('notice'); // text only: no allergen notice
  });

  it('dietary is AND; hidden items never appear; allergen exclusion covers may_contain', async () => {
    const f = await danishMenu();
    expect(namesOf(await menuWith(f, { dietary: 'vegan' }))).toEqual([
      'Falafel',
      'Grøn salat',
      'Vand',
    ]);
    const both = await menuWith(f, { dietary: 'vegetarian,vegan' });
    expect(namesOf(both)).toEqual(['Falafel', 'Grøn salat']);
    expect(both.body.notice).toEqual({ da: expect.any(String), en: expect.any(String) });
    expect(namesOf(await menuWith(f, { dietary: 'vegan,gluten_free' }))).toEqual(['Grøn salat']);

    // contains (milk, gluten) and may_contain (eggs, sesame) both exclude.
    expect(namesOf(await menuWith(f, { excludeAllergens: 'milk' }))).not.toContain(
      'Rødgrød med fløde',
    );
    expect(namesOf(await menuWith(f, { excludeAllergens: 'eggs' }))).not.toContain('Smørrebrød');
    expect(namesOf(await menuWith(f, { excludeAllergens: 'sesame,gluten,milk' }))).toEqual([
      'Grøn salat',
      'Vand',
    ]);
    for (const query of [
      { dietary: 'vegan' },
      { excludeAllergens: 'gluten' },
      { q: 'vegansk' },
    ] as Record<string, string>[]) {
      const names = namesOf(await menuWith(f, query));
      expect(names.filter((n) => n.startsWith('Vegansk'))).toEqual([]);
    }
    const unknown = await menuWith(f, { excludeAllergens: 'gluten,shellfish' });
    expect(unknown.status).toBe(400);
    expect(unknown.body.code).toBe('VALIDATION_FAILED');
  });

  it('price range uses the cheapest variant; invalid ranges are refused', async () => {
    const f = await danishMenu();
    const mid = await menuWith(f, { minPriceOre: String(kr(50)), maxPriceOre: String(kr(60)) });
    // Falafel: default variant 85 kr., base 90 kr., but from 55 kr.
    expect(namesOf(mid)).toEqual(['Falafel']);
    expect(mid.body.categories[0].items[0]).toMatchObject({
      priceOre: kr(85),
      fromPriceOre: kr(55),
    });
    expect(namesOf(await menuWith(f, { maxPriceOre: String(kr(45)) }))).toEqual([
      'Rødgrød med fløde',
      'Vand',
    ]);
    for (const query of [
      { minPriceOre: '6000', maxPriceOre: '5000' },
      { minPriceOre: '-1' },
      { maxPriceOre: '12.5' },
      { sort: 'price' },
    ] as Record<string, string>[]) {
      expect((await menuWith(f, query)).status, JSON.stringify(query)).toBe(400);
    }
  });

  it('unfiltered stays as before; filters never pollute the cache; tenancy holds', async () => {
    const f = await danishMenu();
    const before = await publicMenu(f);
    expect(Object.keys(before.body)).toEqual(['categories']);
    const all = namesOf(before);
    expect(all).toEqual(['Rødgrød med fløde', 'Smørrebrød', 'Falafel', 'Grøn salat', 'Vand']);
    for (const c of before.body.categories as PubCategory[]) {
      for (const i of c.items) expect(i).not.toHaveProperty('fromPriceOre');
    }
    expect(namesOf(await menuWith(f, { dietary: 'vegan' }))).toHaveLength(3);
    const after = await publicMenu(f);
    expect(after.body).toEqual(before.body);
    expect(after.headers['cache-control']).toBe('public, max-age=15');

    // A draft restaurant stays hidden with any filter.
    const draft = await fixture('Filter Draft');
    expect(
      (await request(app).get(`/api/v1/restaurants/${draft.restaurant.slug}/menu?dietary=vegan`))
        .status,
    ).toBe(404);
  });
});

describe('import', () => {
  const csv = [
    'category;sku;name_da;name_en;price;allergens;dietary;variants;modifier_groups',
    'Pizza;P1;Margherita;;79;"gluten;milk";vegetarian;"Lille=79;Stor=99*;Familie=189";toppings',
    'Pizza;P2;Pepperoni;;89;"gluten;milk";spicy_1;"Lille=89;Stor=109*";toppings',
    'Pizza;P3;Hawaii;;89;;;;',
    'Smørrebrød;S1;Æg & rejer;Egg & shrimp;65,50;"eggs;crustaceans";;;',
  ].join('\n');

  async function withToppings(f: Fixture) {
    await f.api('post', '/modifier-groups').send({
      code: 'toppings',
      nameDa: 'Ekstra fyld',
      minSelect: 0,
      maxSelect: 5,
      options: [{ nameDa: 'Skinke', priceDeltaOre: 1000 }],
    });
  }

  const importCsv = (f: Fixture, body: string, query = '', auth?: string) =>
    f
      .api('post', `/import${query}`, auth)
      .set('Content-Type', 'text/csv; charset=utf-8')
      .send(body);

  const liveItems = (f: Fixture) =>
    infra.deps.db
      .select()
      .from(menuItems)
      .where(and(eq(menuItems.restaurantId, f.restaurant.id), isNull(menuItems.deletedAt)));

  it('dry run → apply → re-apply is idempotent; replace deletes missing SKUs', async () => {
    const f = await fixture('Import Pizza');
    await withToppings(f);

    const dry = await importCsv(f, csv);
    expect(dry.status).toBe(200);
    expect(dry.body).toMatchObject({
      dryRun: true,
      categories: { created: 2, updated: 0 },
      items: { created: 4, updated: 0, unchanged: 0, deleted: 0 },
      undeclaredAllergens: 1,
    });
    expect(await liveItems(f)).toHaveLength(0); // nothing written

    const applied = await importCsv(f, csv, '?dryRun=false');
    expect(applied.body).toMatchObject({ dryRun: false, items: { created: 4 } });
    const tree = (await f.api('get', '')).body;
    expect(tree.categories.map((c: { nameDa: string }) => c.nameDa)).toEqual([
      'Pizza',
      'Smørrebrød',
    ]);
    const p1 = tree.categories[0].items[0];
    expect(p1).toMatchObject({
      sku: 'P1',
      priceOre: 9900,
      allergensDeclared: true,
      dietaryFlags: ['vegetarian'],
    });
    expect(p1.variants.map((v: { nameDa: string }) => v.nameDa)).toEqual([
      'Lille',
      'Stor',
      'Familie',
    ]);
    expect(p1.modifierGroupIds).toHaveLength(1);
    expect(tree.categories[0].items[2]).toMatchObject({
      sku: 'P3',
      issues: ['ALLERGENS_NOT_DECLARED'],
    });
    expect(tree.categories[1].items[0]).toMatchObject({ nameDa: 'Æg & rejer', priceOre: 6550 });

    const variantIds = p1.variants.map((v: { id: string }) => v.id);
    const again = await importCsv(f, csv, '?dryRun=false');
    expect(again.body).toMatchObject({
      categories: { created: 0, updated: 2 },
      items: { created: 0, updated: 0, unchanged: 4 },
    });
    expect(await liveItems(f)).toHaveLength(4);
    // Variants matched by name keep their ids (carts referencing them stay valid).
    const p1Again = (await f.api('get', '')).body.categories[0].items[0];
    expect(p1Again.variants.map((v: { id: string }) => v.id)).toEqual(variantIds);

    const changed = csv
      .replace('Pizza;P2;Pepperoni;;89', 'Pizza;P2;Pepperoni;;95')
      .split('\n')
      .filter((l) => !l.includes('S1;'))
      .join('\n');
    const replace = await importCsv(f, changed, '?dryRun=false&mode=replace');
    expect(replace.body.items).toMatchObject({ updated: 1, unchanged: 2, deleted: 1 });
    expect((await liveItems(f)).map((i) => i.sku).sort()).toEqual(['P1', 'P2', 'P3']);

    const history = await infra.deps.db
      .select()
      .from(menuImports)
      .where(eq(menuImports.restaurantId, f.restaurant.id));
    expect(history.map((h) => h.status).sort()).toEqual([
      'applied',
      'applied',
      'applied',
      'dry_run',
    ]);
  });

  it('a file with errors changes nothing and lists the rows', async () => {
    const f = await fixture('Import Errors');
    const bad = await importCsv(
      f,
      'category,sku,name_da,price,allergens,modifier_groups\nA,1,Ok,10,none,\nA,2,,abc,none,\nA,3,X,10,peanut,',
      '?dryRun=false',
    );
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe('IMPORT_INVALID');
    expect(bad.body.errors.map((e: { row?: number }) => e.row)).toEqual(
      expect.arrayContaining([3, 4]),
    );
    const unknownGroup = await importCsv(
      f,
      'category,sku,name_da,price,modifier_groups\nA,1,Ok,10,nope',
      '?dryRun=false',
    );
    expect(unknownGroup.body.code).toBe('IMPORT_INVALID');
    expect(await liveItems(f)).toHaveLength(0);
    expect(
      (
        await infra.deps.db
          .select()
          .from(menuCategories)
          .where(eq(menuCategories.restaurantId, f.restaurant.id))
      ).length,
    ).toBe(0);
    expect(
      (await f.api('post', '/import').set('Content-Type', 'text/plain').send('x')).status,
    ).toBe(415);
    expect((await importCsv(f, csv, '', f.staff.cashier)).status).toBe(403);
  });

  it('JSON import with modifier groups; admins (sales) can import for a restaurant', async () => {
    const f = await fixture('Import Json');
    const body = {
      modifierGroups: [
        {
          code: 'spice',
          nameDa: 'Styrke',
          minSelect: 1,
          maxSelect: 1,
          options: [{ nameDa: 'Mild' }, { nameDa: 'Stærk' }],
        },
      ],
      categories: [
        {
          nameDa: 'Karry',
          availableWindow: { from: '11:00', until: '22:00' },
          items: [
            {
              sku: 'K1',
              nameDa: 'Butter chicken',
              priceOre: 13900,
              allergens: [{ code: 'milk', level: 'contains' }],
              modifierGroups: ['spice'],
            },
          ],
        },
      ],
    };
    const res = await f.api('post', '/import?dryRun=false').send(body);
    expect(res.body).toMatchObject({ modifierGroups: { created: 1 }, items: { created: 1 } });
    const tree = (await f.api('get', '')).body;
    expect(tree.modifierGroups[0]).toMatchObject({ code: 'spice', minSelect: 1, required: true });
    expect(tree.categories[0].availableWindow).toEqual({ from: '11:00', until: '22:00' });

    const sales = await bearer((await createUser('sales')).id, 'sales');
    const support = await bearer((await createUser('support')).id, 'support');
    const adminUrl = `/api/v1/admin/restaurants/${f.restaurant.id}/menu/import`;
    expect(
      (await request(app).post(adminUrl).set('Authorization', support).send(body)).status,
    ).toBe(403);
    const admin = await request(app).post(adminUrl).set('Authorization', sales).send(body);
    expect(admin.body).toMatchObject({
      dryRun: true,
      modifierGroups: { updated: 1 },
      items: { unchanged: 1 },
    });
    expect(
      (
        await request(app)
          .post(`/api/v1/admin/restaurants/${uuidv7()}/menu/import`)
          .set('Authorization', sales)
          .send(body)
      ).status,
    ).toBe(404);
  });
});

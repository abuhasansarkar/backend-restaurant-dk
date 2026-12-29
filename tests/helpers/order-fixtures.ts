import { randomInt } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { Express } from 'express';
import request from 'supertest';
import { v7 as uuidv7 } from 'uuid';
import { expect } from 'vitest';
import { FAKE_ADDRESSES } from '../../src/integrations/address/fake-address-provider.js';
import type { GeoPoint } from '../../src/models/columns.js';
import { openingHours } from '../../src/models/hours.js';
import { menuCategories, menuItems } from '../../src/models/menu.js';
import { merchants, restaurants } from '../../src/models/merchants.js';
import { payments, restaurantOrders } from '../../src/models/orders.js';
import { users } from '../../src/models/users.js';
import { SYSTEM_ACTOR } from '../../src/services/audit.service.js';
import type { MembershipService } from '../../src/services/membership.service.js';
import type { TokenService } from '../../src/services/token.service.js';
import { createZoneService } from '../../src/services/zone.service.js';
import type { TestInfra } from './test-app.js';

/**
 * Order fixtures shared by the order (F14) and delivery (F16) tests: a live shop with a dish,
 * a zone and one person per role, customers and guests, and placing an order.
 * `ctx` is read lazily (the containers start in beforeAll).
 */
export function createOrderFixtures(
  ctx: () => { infra: TestInfra; app: Express; memberships: MembershipService },
  tokens: TokenService,
) {
  const HOME = FAKE_ADDRESSES.find((a) => a.street === 'Vestergade' && a.postcode === '5000')!;
  const near = (p: GeoPoint, north: number): GeoPoint => ({
    lat: p.lat + north / 111_320,
    lng: p.lng,
  });
  let seq = 0;
  // Sequential from a random start: unique within a test file (verified phones are unique).
  let phoneSeq = randomInt(0, 800_000);
  const phone = () => `+4561${String(100_000 + (phoneSeq++ % 900_000))}`;

  async function user(label: string, verifiedPhone = false) {
    const [u] = await ctx()
      .infra.deps.db.insert(users)
      .values({
        email: `orders-${label}-${Date.now()}-${seq++}@example.dk`,
        firstName: label,
        phoneE164: phone(),
        phoneVerifiedAt: verifiedPhone ? new Date() : null,
      })
      .returning();
    return u!;
  }

  const bearerFor = async (userId: string, admin?: 'super' | 'support') =>
    `Bearer ${await tokens.signAccess({
      userId,
      sessionId: uuidv7(),
      mfa: !!admin,
      ...(admin ? { adminRole: admin } : {}),
    })}`;

  type Role = 'owner' | 'manager' | 'cashier' | 'kitchen' | 'driver';

  /** A live restaurant 1 km from HOME (zone 3 km, 29 kr) with a 100 kr dish, open all day, and staff. */
  async function shop(name = `Shop ${seq++}`) {
    const db = ctx().infra.deps.db;
    const [merchant] = await db
      .insert(merchants)
      .values({
        legalName: `${name} ApS`,
        cvr: String(randomInt(10_000_000, 99_999_999)),
        status: 'verified',
      })
      .returning();
    const [r] = await db
      .insert(restaurants)
      .values({
        merchantId: merchant!.id,
        name,
        slug: `orders-${seq++}-${Date.now()}`,
        location: near(HOME.location, 1000),
        addressStreet: 'Testvej 1',
        addressPostcode: '5000',
        addressCity: 'Odense C',
      })
      .returning();
    await createZoneService({ db }).create(
      { restaurantId: r!.id, merchantId: merchant!.id },
      {
        kind: 'radius',
        name: 'Zone',
        radiusM: 3000,
        deliveryFeeOre: 2900,
        minOrderOre: 5000,
        extraMinutes: 0,
        priority: 0,
        active: true,
      },
      SYSTEM_ACTOR,
    );
    await db.insert(openingHours).values(
      [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({
        restaurantId: r!.id,
        weekday,
        opensAt: '00:00',
        closesAt: '24:00',
      })),
    );
    const [cat] = await db
      .insert(menuCategories)
      .values({ restaurantId: r!.id, nameDa: 'Menu' })
      .returning();
    const [dish] = await db
      .insert(menuItems)
      .values({
        restaurantId: r!.id,
        categoryId: cat!.id,
        nameDa: 'Ret',
        basePriceOre: 10000,
        allergensDeclaredAt: new Date(),
      })
      .returning();
    await db.update(restaurants).set({ status: 'live' }).where(eq(restaurants.id, r!.id));

    const staff = {} as Record<Role, { id: string; bearer: string; phone: string }>;
    for (const role of ['owner', 'manager', 'cashier', 'kitchen', 'driver'] as const) {
      const u = await user(`${name}-${role}`, true);
      await ctx().memberships.addMember({
        merchantId: merchant!.id,
        userId: u.id,
        ...(role === 'owner' ? { isOwner: true } : { roles: [{ restaurantId: r!.id, role }] }),
      });
      staff[role] = { id: u.id, bearer: await bearerFor(u.id), phone: u.phoneE164! };
    }
    const base = `/api/v1/merchant/restaurants/${r!.id}/orders`;
    const api = (method: 'get' | 'post', path: string, role: Role = 'manager', body?: object) => {
      const agent = request(ctx().app);
      const req = agent[method](`${base}${path}`).set('Authorization', staff[role].bearer);
      return body ? req.send(body) : req;
    };
    return { ...r!, dish: dish!, staff, api };
  }
  type Shop = Awaited<ReturnType<typeof shop>>;

  /** A customer (Bearer) or a guest (cookies + CSRF) client. */
  function client(opts: { bearer?: string; guestPhone?: string } = {}) {
    const jar = new Map<string, string>();
    const call = async (
      method: 'get' | 'post' | 'put' | 'patch' | 'delete',
      path: string,
      body?: object,
      headers: Record<string, string> = {},
    ) => {
      if (opts.guestPhone && !jar.has('rdk_guest'))
        jar.set('rdk_guest', await tokens.signGuest({ phone: opts.guestPhone }));
      let r = request(ctx().app)[method](`/api/v1${path}`);
      if (jar.size) r = r.set('Cookie', [...jar].map(([k, v]) => `${k}=${v}`).join('; '));
      if (jar.get('rdk_csrf')) r = r.set('x-csrf-token', jar.get('rdk_csrf')!);
      if (opts.bearer) r = r.set('Authorization', opts.bearer);
      for (const [k, v] of Object.entries(headers)) r = r.set(k, v);
      const res = body ? await r.send(body) : await r;
      for (const c of ([] as string[]).concat(res.headers['set-cookie'] ?? [])) {
        const [pair] = c.split(';');
        const [k, v] = pair!.split('=');
        if (!v || /Expires=Thu, 01 Jan 1970/i.test(c)) jar.delete(k!);
        else jar.set(k!, v);
      }
      return res;
    };
    return { jar, call };
  }
  type Client = ReturnType<typeof client>;

  async function customer() {
    const u = await user('customer', true);
    return { user: u, ...client({ bearer: await bearerFor(u.id) }) };
  }

  /** Places one order at the shop (1 dish; delivery to HOME or pickup). */
  async function placeOrder(
    s: Shop,
    c: Client,
    fulfilment: 'delivery' | 'pickup' = 'pickup',
    extra: Record<string, unknown> = {},
  ) {
    await c.call('get', '/cart');
    expect((await c.call('post', '/cart/items', { itemId: s.dish.id })).status).toBe(201);
    if (fulfilment === 'delivery') await c.call('put', '/cart/address', { providerId: HOME.id });
    const res = await c.call(
      'post',
      '/checkouts',
      {
        ...(c.jar.has('rdk_guest') ? { contact: { name: 'Gæst' } } : {}),
        groups: [
          {
            restaurantId: s.id,
            fulfilment,
            paymentMethod: fulfilment === 'delivery' ? 'pay_on_delivery' : 'pay_at_pickup',
            ...extra,
          },
        ],
      },
      { 'Idempotency-Key': `orders-${uuidv7()}` },
    );
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const o = res.body.orders[0] as { id: string; version: number; status: string };
    return { ...o, checkoutId: res.body.id as string };
  }

  const orderRow = async (id: string) =>
    (
      await ctx().infra.deps.db.select().from(restaurantOrders).where(eq(restaurantOrders.id, id))
    )[0]!;
  const paymentOf = async (id: string) =>
    (
      await ctx().infra.deps.db.select().from(payments).where(eq(payments.restaurantOrderId, id))
    )[0]!;

  // ---------- delivery (F16/F17) ----------

  /** The driver app: /api/v1/delivery with the driver's bearer. */
  const driverApi =
    (bearer: string) =>
    (method: 'get' | 'post', path: string, body?: object, headers: Record<string, string> = {}) => {
      let r = request(ctx().app)[method](`/api/v1/delivery${path}`).set('Authorization', bearer);
      for (const [k, v] of Object.entries(headers)) r = r.set(k, v);
      return body ? r.send(body) : r;
    };

  /** A delivery order, accepted (and optionally ready). */
  async function acceptedDelivery(s: Shop, opts: { ready?: boolean } = {}) {
    const c = await customer();
    const o = await placeOrder(s, c, 'delivery');
    const acc = await s.api('post', `/${o.id}/accept`, 'manager', { prepMinutes: 15, version: 1 });
    expect(acc.status, JSON.stringify(acc.body)).toBe(200);
    if (opts.ready) await markReady(s, o.id);
    return { o, c };
  }

  async function markReady(s: Shop, orderId: string) {
    const { version } = await orderRow(orderId);
    const res = await s.api('post', `/${orderId}/status`, 'kitchen', { to: 'ready', version });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  }

  async function assign(
    s: Shop,
    orderId: string,
    driverUserId: string,
    role: 'manager' | 'cashier' = 'manager',
  ) {
    return s.api('post', `/${orderId}/assign`, role, { driverUserId });
  }

  /** Assigned → accepted → picked up → out for delivery. Returns the task id. */
  async function onTheRoad(
    s: Shop,
    orderId: string,
    driverId = s.staff.driver.id,
    bearer = s.staff.driver.bearer,
  ) {
    const a = await assign(s, orderId, driverId);
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    const id = a.body.assignment.id as string;
    const d = driverApi(bearer);
    expect((await d('post', `/tasks/${id}/accept`)).status).toBe(200);
    expect((await d('post', `/tasks/${id}/picked-up`)).status).toBe(200);
    expect((await d('post', `/tasks/${id}/out-for-delivery`)).status).toBe(200);
    return id;
  }

  return {
    HOME,
    near,
    phone,
    user,
    bearerFor,
    shop,
    client,
    customer,
    placeOrder,
    orderRow,
    paymentOf,
    driverApi,
    acceptedDelivery,
    markReady,
    assign,
    onTheRoad,
  };
}

export type OrderFixtures = ReturnType<typeof createOrderFixtures>;
export type Shop = Awaited<ReturnType<OrderFixtures['shop']>>;
export type Client = ReturnType<OrderFixtures['client']>;

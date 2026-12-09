import { randomInt } from 'node:crypto';
import cookieParser from 'cookie-parser';
import { eq } from 'drizzle-orm';
import express, { type Express } from 'express';
import request from 'supertest';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildOpenApiDocument } from '../../src/docs/openapi.js';
import { authenticate } from '../../src/middlewares/authenticate.js';
import { errorHandler } from '../../src/middlewares/errorHandler.js';
import { authorize, authorizeAdmin, tenantScope } from '../../src/middlewares/tenant.js';
import { merchants, restaurants, type StaffRole } from '../../src/models/merchants.js';
import { users, type AdminRole } from '../../src/models/users.js';
import {
  MERCHANT_BASE_PATH,
  MERCHANT_ROUTES,
} from '../../src/routes/merchant/merchant-route-table.js';
import { createAccessService, type AccessService } from '../../src/services/access.service.js';
import {
  createMembershipService,
  type MembershipService,
} from '../../src/services/membership.service.js';
import { createTokenService } from '../../src/services/token.service.js';
import { startTestInfra, testConfig, type TestInfra } from '../helpers/test-app.js';

let infra: TestInfra;
let app: Express;
let access: AccessService;
let memberships: MembershipService;
const tokens = createTokenService(testConfig().auth.accessTokenSecret);

beforeAll(async () => {
  infra = await startTestInfra();
  app = infra.makeApp();
  access = createAccessService({ db: infra.deps.db, redis: infra.deps.redis });
  memberships = createMembershipService({ db: infra.deps.db, access });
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

/** Bearer header for a user (non-browser clients use Bearer, so no CSRF header is needed). */
async function bearer(userId: string, admin?: { role: AdminRole; mfa: boolean }) {
  const token = await tokens.signAccess({
    userId,
    sessionId: uuidv7(),
    mfa: admin?.mfa ?? false,
    ...(admin ? { adminRole: admin.role } : {}),
  });
  return `Bearer ${token}`;
}

async function createRestaurant(merchantId: string, name: string) {
  const [row] = await infra.deps.db
    .insert(restaurants)
    .values({ merchantId, name, slug: `${name.toLowerCase().replace(/\W+/g, '-')}-${seq++}` })
    .returning();
  await access.invalidateMerchant(merchantId);
  return row!;
}

/** A merchant with two restaurants and one person per role (staff roles in restaurant 1). */
async function createMerchantFixture(name: string) {
  const [merchant] = await infra.deps.db
    .insert(merchants)
    .values({ legalName: `${name} ApS`, cvr: String(randomInt(10_000_000, 99_999_999)) })
    .returning();
  const r1 = await createRestaurant(merchant!.id, `${name} One`);
  const r2 = await createRestaurant(merchant!.id, `${name} Two`);

  const owner = await createUser(`${name}-owner`);
  await memberships.addMember({ merchantId: merchant!.id, userId: owner.id, isOwner: true });

  const staff = {} as Record<StaffRole, { id: string; membershipId: string }>;
  for (const role of ['manager', 'cashier', 'kitchen', 'driver'] as const) {
    const user = await createUser(`${name}-${role}`);
    const membershipId = await memberships.addMember({
      merchantId: merchant!.id,
      userId: user.id,
      roles: [{ restaurantId: r1.id, role }],
    });
    staff[role] = { id: user.id, membershipId };
  }
  return { merchant: merchant!, r1, r2, owner, staff };
}

type Fixture = Awaited<ReturnType<typeof createMerchantFixture>>;

const ownerAccess = async (f: Fixture) => (await access.get(f.owner.id))!;

/** Fills path parameters: restaurantId as given, any other id with a random uuid. */
function fillPath(path: string, restaurantId: string) {
  return (
    MERCHANT_BASE_PATH +
    path.replace(/:(\w+)/g, (_m, name: string) =>
      name === 'restaurantId' ? restaurantId : uuidv7(),
    )
  );
}

function call(method: string, url: string, auth?: string) {
  const req = request(app)[method as 'get'](url);
  if (auth) req.set('Authorization', auth);
  return method === 'get' || method === 'delete' ? req : req.send({});
}

/** Small app that guards probe routes with tenantScope/authorize (for permissions no real route uses yet). */
function probeApp() {
  const probe = express();
  probe.use(cookieParser());
  probe.use(authenticate(tokens));
  const ok = (_req: express.Request, res: express.Response) => {
    res.json({ ok: true });
  };
  probe.get(
    '/r/:restaurantId/menu',
    tenantScope(access, { param: 'restaurantId' }),
    authorize('menu.write'),
    ok,
  );
  probe.get(
    '/r/:restaurantId/read',
    tenantScope(access, { param: 'restaurantId' }),
    authorize('restaurant.read'),
    ok,
  );
  probe.get('/staff', tenantScope(access), authorize('staff.read'), ok);
  probe.get('/admin/catalog', authorizeAdmin('admin.catalog.write'), ok);
  probe.get('/admin/orders', authorizeAdmin('admin.order.read'), ok);
  probe.use(errorHandler);
  return probe;
}

// ---------- tests ----------

describe('cross-tenant matrix (every merchant route)', () => {
  let a: Fixture;
  let b: Fixture;
  let customer: { id: string };

  beforeAll(async () => {
    a = await createMerchantFixture('Alpha');
    b = await createMerchantFixture('Bravo');
    customer = await createUser('customer');
  });

  const restaurantRoutes = MERCHANT_ROUTES.filter((r) => r.scope === 'restaurant');
  const merchantRoutes = MERCHANT_ROUTES.filter((r) => r.scope === 'merchant');
  // Onboarding routes for signed-in users who are not staff yet: they only require a login.
  const userRoutes = MERCHANT_ROUTES.filter((r) => r.scope === 'user');

  it('covers every route in the table', () => {
    expect(restaurantRoutes.length + merchantRoutes.length + userRoutes.length).toBe(
      MERCHANT_ROUTES.length,
    );
    // A user-scope route must never expose tenant data: it is the explicit exception list.
    expect(userRoutes.map((r) => r.id).sort()).toEqual(
      ['onboarding.apply', 'onboarding.cvrLookup', 'onboarding.myApplication'].sort(),
    );
    expect(restaurantRoutes.length).toBeGreaterThan(0);
  });

  describe.each(restaurantRoutes.map((r) => [`${r.method.toUpperCase()} ${r.path}`, r] as const))(
    '%s',
    (_name, spec) => {
      it('returns 404 for another merchant’s restaurant (owner and every role)', async () => {
        const actors = [a.owner.id, ...Object.values(a.staff).map((s) => s.id)];
        for (const userId of actors) {
          const res = await call(spec.method, fillPath(spec.path, b.r1.id), await bearer(userId));
          expect(res.status, `user ${userId}`).toBe(404);
          expect(res.body.code).toBe('NOT_FOUND');
        }
      });

      it('returns 404 for a restaurant of the same merchant the user is not assigned to', async () => {
        for (const s of Object.values(a.staff)) {
          const res = await call(spec.method, fillPath(spec.path, a.r2.id), await bearer(s.id));
          expect(res.status).toBe(404);
        }
      });

      it('returns 404 for malformed and unknown ids, and for non-staff users', async () => {
        const auth = await bearer(a.owner.id);
        expect((await call(spec.method, fillPath(spec.path, 'not-a-uuid'), auth)).status).toBe(404);
        expect((await call(spec.method, fillPath(spec.path, uuidv7()), auth)).status).toBe(404);
        const asCustomer = await call(
          spec.method,
          fillPath(spec.path, a.r1.id),
          await bearer(customer.id),
        );
        expect(asCustomer.status).toBe(404);
      });

      it('returns 401 without authentication', async () => {
        expect((await call(spec.method, fillPath(spec.path, a.r1.id))).status).toBe(401);
      });
    },
  );

  describe.each(merchantRoutes.map((r) => [`${r.method.toUpperCase()} ${r.path}`, r] as const))(
    '%s',
    (_name, spec) => {
      it('is refused to non-staff and anonymous users', async () => {
        const url = MERCHANT_BASE_PATH + spec.path;
        expect((await call(spec.method, url, await bearer(customer.id))).status).toBe(403);
        expect((await call(spec.method, url)).status).toBe(401);
      });
    },
  );

  describe.each(userRoutes.map((r) => [`${r.method.toUpperCase()} ${r.path}`, r] as const))(
    '%s',
    (_name, spec) => {
      it('requires authentication', async () => {
        const url = MERCHANT_BASE_PATH + spec.path.replace(/:(\w+)/g, '10000009');
        expect((await call(spec.method, url)).status).toBe(401);
      });
    },
  );

  it('documents every merchant route in OpenAPI with x-permissions', () => {
    const doc = buildOpenApiDocument() as unknown as {
      paths: Record<string, Record<string, Record<string, unknown>>>;
    };
    for (const spec of MERCHANT_ROUTES) {
      const path = MERCHANT_BASE_PATH + spec.path.replace(/:(\w+)/g, '{$1}');
      const op = doc.paths[path]?.[spec.method];
      expect(op, `${spec.method} ${path}`).toBeDefined();
      expect(op!['x-permissions']).toEqual(spec.permission ? [spec.permission] : []);
    }
  });

  it('lets each user see only their own restaurants', async () => {
    const ownerMe = await request(app)
      .get('/api/v1/merchant/me')
      .set('Authorization', await bearer(a.owner.id));
    expect(ownerMe.status).toBe(200);
    expect(ownerMe.body.merchant.id).toBe(a.merchant.id);
    expect(ownerMe.body.isOwner).toBe(true);
    expect(ownerMe.body.restaurants.map((r: { id: string }) => r.id).sort()).toEqual(
      [a.r1.id, a.r2.id].sort(),
    );

    const managerMe = await request(app)
      .get('/api/v1/merchant/me')
      .set('Authorization', await bearer(a.staff.manager.id));
    expect(managerMe.body.restaurants).toHaveLength(1);
    expect(managerMe.body.restaurants[0]).toMatchObject({ id: a.r1.id, roles: ['manager'] });
    expect(managerMe.body.restaurants[0].permissions).toContain('menu.write');

    const driverMe = await request(app)
      .get('/api/v1/merchant/me')
      .set('Authorization', await bearer(a.staff.driver.id));
    expect(driverMe.body.restaurants[0].permissions).toEqual(['restaurant.read', 'delivery.own']);

    const own = await request(app)
      .get(`/api/v1/merchant/restaurants/${a.r1.id}`)
      .set('Authorization', await bearer(a.staff.kitchen.id));
    expect(own.status).toBe(200);
    expect(own.body).toMatchObject({ id: a.r1.id, merchantId: a.merchant.id, roles: ['kitchen'] });
  });

  it('includes memberships in /me/session', async () => {
    const res = await request(app)
      .get('/api/v1/me/session')
      .set('Authorization', await bearer(a.staff.cashier.id));
    expect(res.body.memberships).toEqual([
      {
        merchantId: a.merchant.id,
        merchantName: 'Alpha ApS',
        merchantStatus: 'applied',
        isOwner: false,
        restaurants: [{ id: a.r1.id, name: 'Alpha One', status: a.r1.status, roles: ['cashier'] }],
      },
    ]);
    const asCustomer = await request(app)
      .get('/api/v1/me/session')
      .set('Authorization', await bearer(customer.id));
    expect(asCustomer.body.memberships).toEqual([]);
  });
});

describe('authorize()', () => {
  let f: Fixture;
  let probe: Express;

  beforeAll(async () => {
    f = await createMerchantFixture('Charlie');
    probe = probeApp();
  });

  it('checks the named permission for the restaurant', async () => {
    const get = async (path: string, userId: string) =>
      request(probe)
        .get(path)
        .set('Authorization', await bearer(userId));
    expect((await get(`/r/${f.r1.id}/menu`, f.owner.id)).status).toBe(200);
    expect((await get(`/r/${f.r2.id}/menu`, f.owner.id)).status).toBe(200);
    expect((await get(`/r/${f.r1.id}/menu`, f.staff.manager.id)).status).toBe(200);
    const cashier = await get(`/r/${f.r1.id}/menu`, f.staff.cashier.id);
    expect(cashier.status).toBe(403);
    expect(cashier.body).toMatchObject({ code: 'FORBIDDEN', permission: 'menu.write' });
    expect((await get(`/r/${f.r1.id}/read`, f.staff.driver.id)).status).toBe(200);
  });

  it('merchant-level routes need the permission in at least one restaurant', async () => {
    const get = async (userId: string) =>
      request(probe)
        .get('/staff')
        .set('Authorization', await bearer(userId));
    expect((await get(f.owner.id)).status).toBe(200);
    expect((await get(f.staff.manager.id)).status).toBe(200);
    expect((await get(f.staff.kitchen.id)).status).toBe(403);
  });

  it('blocks writes but allows reads for a suspended merchant', async () => {
    const g = await createMerchantFixture('Delta');
    await infra.deps.db
      .update(merchants)
      .set({ status: 'suspended' })
      .where(eq(merchants.id, g.merchant.id));
    await access.invalidateMerchant(g.merchant.id);

    const auth = await bearer(g.owner.id);
    const write = await request(probe).get(`/r/${g.r1.id}/menu`).set('Authorization', auth);
    expect(write.status).toBe(403);
    expect(write.body.code).toBe('MERCHANT_SUSPENDED');
    expect((await request(probe).get(`/r/${g.r1.id}/read`).set('Authorization', auth)).status).toBe(
      200,
    );
  });

  it('requires admin role, completed TOTP and the permission for admin routes', async () => {
    const admin = await createUser('admin');
    const get = async (path: string, role: AdminRole, mfa = true) =>
      request(probe)
        .get(path)
        .set('Authorization', await bearer(admin.id, { role, mfa }));
    expect((await get('/admin/catalog', 'super')).status).toBe(200);
    expect((await get('/admin/catalog', 'support')).status).toBe(403);
    expect((await get('/admin/orders', 'support')).status).toBe(200);
    expect((await get('/admin/orders', 'sales')).status).toBe(403);
    expect((await get('/admin/catalog', 'super', false)).status).toBe(403);
    expect(
      (
        await request(probe)
          .get('/admin/orders')
          .set('Authorization', await bearer(f.owner.id))
      ).status,
    ).toBe(403);
    expect((await request(probe).get('/admin/orders')).status).toBe(401);
  });
});

describe('membership changes take effect on the next request', () => {
  it('removal, new roles, new restaurants and blocking are effective immediately', async () => {
    const f = await createMerchantFixture('Echo');
    const auth = await bearer(f.staff.cashier.id);
    const getR = (id: string) =>
      request(app).get(`/api/v1/merchant/restaurants/${id}`).set('Authorization', auth);

    // Warm the cache.
    expect((await getR(f.r1.id)).status).toBe(200);
    expect((await getR(f.r2.id)).status).toBe(404);

    await memberships.setRoles(await ownerAccess(f), f.staff.cashier.membershipId, [
      { restaurantId: f.r1.id, role: 'cashier' },
      { restaurantId: f.r2.id, role: 'kitchen' },
    ]);
    expect((await getR(f.r2.id)).status).toBe(200);

    // Owners see a newly created restaurant right away.
    const r3 = await createRestaurant(f.merchant.id, 'Echo Three');
    const ownerGet = await request(app)
      .get(`/api/v1/merchant/restaurants/${r3.id}`)
      .set('Authorization', await bearer(f.owner.id));
    expect(ownerGet.status).toBe(200);

    await memberships.removeMember(await ownerAccess(f), f.staff.cashier.membershipId);
    expect((await getR(f.r1.id)).status).toBe(404);

    await infra.deps.db
      .update(users)
      .set({ status: 'blocked' })
      .where(eq(users.id, f.staff.kitchen.id));
    await access.invalidateUsers([f.staff.kitchen.id]);
    const blocked = await request(app)
      .get(`/api/v1/merchant/restaurants/${f.r1.id}`)
      .set('Authorization', await bearer(f.staff.kitchen.id));
    expect(blocked.status).toBe(404);
  });

  it('emits membership.changed in the outbox', async () => {
    const f = await createMerchantFixture('Foxtrot');
    const rows = await infra.deps.pool.query<{ payload: { userId: string; change: string } }>(
      `select payload from outbox where event_type = 'membership.changed' and aggregate_id = $1`,
      [f.merchant.id],
    );
    expect(rows.rows.map((r) => r.payload.change)).toEqual([
      'added',
      'added',
      'added',
      'added',
      'added',
    ]);
  });
});

describe('owner protection and staff management rules', () => {
  it('managers cannot change or remove owners', async () => {
    const f = await createMerchantFixture('Golf');
    const manager = (await access.get(f.staff.manager.id))!;
    const owner = await ownerAccess(f);
    await expect(memberships.removeMember(manager, owner.membershipId)).rejects.toMatchObject({
      code: 'OWNER_PROTECTED',
    });
    await expect(memberships.setRoles(manager, owner.membershipId, [])).rejects.toMatchObject({
      code: 'OWNER_PROTECTED',
    });
    await expect(
      memberships.setOwner(manager, f.staff.cashier.membershipId, true),
    ).rejects.toMatchObject({
      code: 'OWNER_PROTECTED',
    });
  });

  it('the last owner can be neither removed nor demoted', async () => {
    const f = await createMerchantFixture('Hotel');
    const owner = await ownerAccess(f);
    await expect(memberships.removeMember(owner, owner.membershipId)).rejects.toMatchObject({
      code: 'LAST_OWNER',
    });
    await expect(memberships.setOwner(owner, owner.membershipId, false)).rejects.toMatchObject({
      code: 'LAST_OWNER',
    });

    // With a second owner, the first may step down.
    await memberships.setOwner(owner, f.staff.manager.membershipId, true);
    await memberships.setOwner(owner, owner.membershipId, false);
    expect((await access.get(f.owner.id))!.isOwner).toBe(false);
  });

  it('managers manage only staff of restaurants they manage', async () => {
    const f = await createMerchantFixture('India');
    const manager = (await access.get(f.staff.manager.id))!;

    // Granting a role in a restaurant the manager does not manage.
    await expect(
      memberships.setRoles(manager, f.staff.cashier.membershipId, [
        { restaurantId: f.r2.id, role: 'cashier' },
      ]),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // A colleague who also works in restaurant 2 is out of the manager's reach.
    await memberships.setRoles(await ownerAccess(f), f.staff.kitchen.membershipId, [
      { restaurantId: f.r1.id, role: 'kitchen' },
      { restaurantId: f.r2.id, role: 'kitchen' },
    ]);
    await expect(
      memberships.removeMember(manager, f.staff.kitchen.membershipId),
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });

    // Within their restaurant it works.
    await memberships.setRoles(manager, f.staff.cashier.membershipId, [
      { restaurantId: f.r1.id, role: 'kitchen' },
    ]);
    await memberships.removeMember(manager, f.staff.driver.membershipId);
    expect(await access.get(f.staff.driver.id)).toBeNull();
  });

  it('cannot touch another merchant’s memberships (404)', async () => {
    const f = await createMerchantFixture('Juliet');
    const g = await createMerchantFixture('Kilo');
    await expect(
      memberships.removeMember(await ownerAccess(f), g.staff.cashier.membershipId),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('database guarantees', () => {
  it('rejects roles in a restaurant of another merchant', async () => {
    const f = await createMerchantFixture('Lima');
    const g = await createMerchantFixture('Mike');
    const user = await createUser('crossover');
    await expect(
      memberships.addMember({
        merchantId: f.merchant.id,
        userId: user.id,
        roles: [{ restaurantId: g.r1.id, role: 'cashier' }],
      }),
    ).rejects.toMatchObject({ code: 'RESTAURANT_NOT_IN_MERCHANT' });

    // Even a direct insert that bypasses the service is refused by the composite foreign key.
    const membershipId = await memberships.addMember({
      merchantId: f.merchant.id,
      userId: user.id,
    });
    await expect(
      infra.deps.pool.query(
        `insert into membership_restaurant_roles (membership_id, merchant_id, restaurant_id, role) values ($1, $2, $3, 'cashier')`,
        [membershipId, f.merchant.id, g.r1.id],
      ),
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('allows one active merchant per person; a removed member can join another', async () => {
    const f = await createMerchantFixture('November');
    const g = await createMerchantFixture('Oscar');
    await expect(
      memberships.addMember({ merchantId: g.merchant.id, userId: f.staff.cashier.id }),
    ).rejects.toMatchObject({ code: 'MEMBER_OF_OTHER_MERCHANT' });

    await memberships.removeMember(await ownerAccess(f), f.staff.cashier.membershipId);
    await memberships.addMember({
      merchantId: g.merchant.id,
      userId: f.staff.cashier.id,
      roles: [{ restaurantId: g.r1.id, role: 'cashier' }],
    });
    expect((await access.get(f.staff.cashier.id))!.merchantId).toBe(g.merchant.id);
  });

  it('enforces the CVR format', async () => {
    await expect(
      infra.deps.db.insert(merchants).values({ legalName: 'Bad', cvr: '12AB' }),
    ).rejects.toMatchObject({ cause: { code: '23514' } });
  });
});

describe('access cache', () => {
  it('falls back to the database when Redis fails', async () => {
    const f = await createMerchantFixture('Papa');
    const broken = createAccessService({
      db: infra.deps.db,
      redis: {
        get: () => Promise.reject(new Error('down')),
        set: () => Promise.reject(new Error('down')),
      } as never,
    });
    expect((await broken.get(f.owner.id))!.merchantId).toBe(f.merchant.id);
  });
});

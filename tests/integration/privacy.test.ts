import { hash } from '@node-rs/argon2';
import { and, eq, sql } from 'drizzle-orm';
import type { Express } from 'express';
import request from 'supertest';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DELETED_NAME, PII_REGISTRY, PRIVACY_EVENTS } from '../../src/config/privacy.js';
import { customerAddresses, postcodes } from '../../src/models/addresses.js';
import { notifications } from '../../src/models/notifications.js';
import { checkouts, restaurantOrders } from '../../src/models/orders.js';
import { outbox } from '../../src/models/platform.js';
import { consents, dataExports, deletionRequests } from '../../src/models/privacy.js';
import { adminUsers, customers, users } from '../../src/models/users.js';
import { createAccessService } from '../../src/services/access.service.js';
import {
  createMembershipService,
  type MembershipService,
} from '../../src/services/membership.service.js';
import { processExport, runRetentionSweep } from '../../src/services/privacy.service.js';
import { createTokenService } from '../../src/services/token.service.js';
import { createOrderFixtures, type Shop } from '../helpers/order-fixtures.js';
import { startTestInfra, testConfig, type TestInfra } from '../helpers/test-app.js';

let infra: TestInfra;
let app: Express;
let memberships: MembershipService;
const tokens = createTokenService(testConfig().auth.accessTokenSecret);
const key = testConfig().auth.encryptionKey;

beforeAll(async () => {
  infra = await startTestInfra();
  app = infra.makeApp();
  const access = createAccessService({ db: infra.deps.db, redis: infra.deps.redis });
  memberships = createMembershipService({ db: infra.deps.db, access });
});

afterAll(async () => {
  await infra?.stop();
});

const fx = createOrderFixtures(() => ({ infra, app, memberships }), tokens);
const { shop, customer, placeOrder, orderRow } = fx;
const PASSWORD = 'Rød-Grød-Med-Fløde-42';

/** A customer with a password, a unique last name and an email we can search for. */
async function person() {
  const c = await customer();
  const lastName = `Privatsen${Math.random().toString(36).slice(2, 8)}`;
  await infra.deps.db
    .update(users)
    .set({ passwordHash: await hash(PASSWORD), lastName, emailVerifiedAt: new Date() })
    .where(eq(users.id, c.user.id));
  const bearer = await fx.bearerFor(c.user.id);
  const me = (method: 'get' | 'put' | 'post' | 'delete', path: string, body?: object) => {
    const r = request(app)[method](`/api/v1/me${path}`).set('Authorization', bearer);
    return body ? r.send(body) : r;
  };
  return { ...c, lastName, me, bearer };
}

async function completedPickup(s: Shop, c: Parameters<typeof placeOrder>[1], note?: string) {
  const o = await placeOrder(s, c, 'pickup', note ? { note } : {});
  expect(
    (await s.api('post', `/${o.id}/accept`, 'kitchen', { prepMinutes: 10, version: 1 })).status,
  ).toBe(200);
  await fx.markReady(s, o.id);
  const paid = await s.api('post', `/${o.id}/mark-paid`, 'cashier', {
    method: 'cash',
    amountOre: 10000,
  });
  expect(paid.status, JSON.stringify(paid.body)).toBe(200);
  const { version } = await orderRow(o.id);
  expect(
    (await s.api('post', `/${o.id}/status`, 'cashier', { to: 'picked_up', version })).status,
  ).toBe(200);
  return o;
}

/** Every text and jsonb cell in the database that contains `needle` (as table.column). */
async function traces(needle: string) {
  const cols = await infra.deps.db.execute<{ table_name: string; column_name: string }>(sql`
    select c.table_name, c.column_name from information_schema.columns c
    join information_schema.tables t on t.table_name = c.table_name and t.table_schema = c.table_schema
    where c.table_schema = 'public' and t.table_type = 'BASE TABLE'
      and c.table_name not like 'audit_logs_%' and c.table_name <> 'spatial_ref_sys'
      and (c.data_type in ('text', 'jsonb', 'ARRAY') or c.udt_name = 'citext')`);
  const found: string[] = [];
  for (const { table_name: t, column_name: c } of cols.rows) {
    const res = await infra.deps.db.execute<{ n: number }>(
      sql`select count(*)::int as n from ${sql.identifier(t)} where ${sql.identifier(c)}::text ilike ${`%${needle}%`}`,
    );
    if (res.rows[0]!.n > 0) found.push(`${t}.${c}`);
  }
  return found;
}

/** Tables the registry keeps after deletion (legal reasons). */
const KEPT = new Set(
  Object.entries(PII_REGISTRY)
    .filter(([, t]) => Object.values(t.personal).some((c) => c.onAccountDeletion === 'keep'))
    .map(([name]) => name),
);

describe('privacy · consents', () => {
  it('records each change with its version; marketing sets the customer flag', async () => {
    const c = await person();
    await infra.deps.db.insert(customers).values({ userId: c.user.id }).onConflictDoNothing();
    const first = await c.me('get', '/consents');
    expect(first.status).toBe(200);
    expect(first.body.items).toEqual([
      { type: 'analytics', granted: false, version: null, updatedAt: null },
      { type: 'marketing', granted: false, version: null, updatedAt: null },
    ]);
    const saved = await c.me('put', '/consents', {
      analytics: true,
      marketing: true,
      version: 'v1',
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body.items.map((i: { granted: boolean }) => i.granted)).toEqual([true, true]);
    const [cust] = await infra.deps.db
      .select()
      .from(customers)
      .where(eq(customers.userId, c.user.id));
    expect(cust!.marketingConsentAt).not.toBeNull();

    await c.me('put', '/consents', { analytics: true, version: 'v1' }); // unchanged: no row
    await c.me('put', '/consents', { marketing: false, version: 'v1' });
    const rows = await infra.deps.db.select().from(consents).where(eq(consents.userId, c.user.id));
    expect(rows).toHaveLength(3);
    const [after] = await infra.deps.db
      .select()
      .from(customers)
      .where(eq(customers.userId, c.user.id));
    expect(after!.marketingConsentAt).toBeNull();
    expect((await c.me('put', '/consents', { version: 'v1' })).status).toBe(400);
    expect((await request(app).get('/api/v1/me/consents')).status).toBe(401);
  });
});

describe('privacy · export', () => {
  it('needs re-authentication, is made by the worker, encrypted, downloadable for 24 h', async () => {
    const s = await shop();
    const c = await person();
    const o = await completedPickup(s, c, `Ring på ${c.lastName}`);
    await c.me('put', '/consents', { analytics: true, version: 'v2' });

    expect((await c.me('post', '/exports', {})).status).toBe(400);
    const wrong = await c.me('post', '/exports', { password: 'not-it' });
    expect(wrong.status).toBe(403);
    expect(wrong.body.code).toBe('REAUTH_FAILED');

    const started = await c.me('post', '/exports', { password: PASSWORD });
    expect(started.status, JSON.stringify(started.body)).toBe(202);
    expect(started.body).toMatchObject({ status: 'pending', downloadUrl: null });
    const id = started.body.id as string;
    expect((await c.me('post', '/exports', { password: PASSWORD })).body).toMatchObject({
      code: 'EXPORT_IN_PROGRESS',
      exportId: id,
    });
    expect((await c.me('get', `/exports/${id}/download`)).body.code).toBe('EXPORT_NOT_READY');

    // The worker.
    const [event] = await infra.deps.db
      .select()
      .from(outbox)
      .where(
        and(
          eq(outbox.eventType, PRIVACY_EVENTS.exportRequested),
          eq(outbox.aggregateId, c.user.id),
        ),
      );
    expect(event!.payload).toMatchObject({ exportId: id });
    const ready = await processExport(infra.deps.db, key, id);
    expect(ready!.status).toBe('ready');
    const [row] = await infra.deps.db.select().from(dataExports).where(eq(dataExports.id, id));
    expect(row!.contentEnc).not.toContain(c.lastName); // encrypted at rest
    const told = await infra.deps.db
      .select()
      .from(outbox)
      .where(
        and(eq(outbox.eventType, PRIVACY_EVENTS.exportReady), eq(outbox.aggregateId, c.user.id)),
      );
    expect(told).toHaveLength(1);

    const status = await c.me('get', `/exports/${id}`);
    expect(status.body).toMatchObject({
      status: 'ready',
      downloadUrl: `/api/v1/me/exports/${id}/download`,
    });
    const file = await c.me('get', `/exports/${id}/download`);
    expect(file.status).toBe(200);
    expect(file.headers['content-disposition']).toMatch(
      /attachment; filename="restaurant-dk-data-/,
    );
    expect(file.headers['cache-control']).toBe('private, no-store');
    const data = JSON.parse(file.text);
    expect(data.format).toBe('restaurant-dk-export/1');
    expect(data.profile).toMatchObject({ email: c.user.email, lastName: c.lastName });
    expect(data.checkouts[0].orders[0]).toMatchObject({
      orderNumber: (await orderRow(o.id)).orderNumber,
      note: `Ring på ${c.lastName}`,
      status: 'completed',
    });
    expect(data.checkouts[0].orders[0].items[0]).toMatchObject({ qty: 1, lineTotalOre: 10000 });
    expect(data.consents[0]).toMatchObject({ type: 'analytics', granted: true, version: 'v2' });
    expect(data.sessions).toBeDefined();

    // Someone else's export, a new one too soon, and after 24 h.
    const other = await person();
    expect((await other.me('get', `/exports/${id}`)).status).toBe(404);
    expect((await other.me('get', `/exports/${id}/download`)).status).toBe(404);
    expect((await c.me('post', '/exports', { password: PASSWORD })).body.code).toBe(
      'EXPORT_TOO_SOON',
    );
    const sweep = await runRetentionSweep(infra.deps.db, new Date(Date.now() + 25 * 3600_000));
    expect(sweep.exportsExpired).toBeGreaterThanOrEqual(1);
    const gone = await c.me('get', `/exports/${id}/download`);
    expect(gone.status).toBe(410);
    expect((await c.me('get', `/exports/${id}`)).body.status).toBe('expired');
  });

  it('an SMS code to the verified phone also confirms; not via /otp/verify', async () => {
    const c = await person();
    const ask = await request(app)
      .post('/api/v1/auth/otp/request')
      .set('Authorization', c.bearer)
      .send({ phone: '+4512345678', purpose: 'reauth' });
    expect(ask.body.code).toBe('PHONE_NOT_VERIFIED'); // not the account's number
    infra.deps.sms.sent.length = 0;
    const sent = await request(app)
      .post('/api/v1/auth/otp/request')
      .set('Authorization', c.bearer)
      .send({ phone: c.user.phoneE164, purpose: 'reauth' });
    expect(sent.status, JSON.stringify(sent.body)).toBe(202);
    const code = /\d{6}/.exec(infra.deps.sms.sent.at(-1)!.text)![0];
    expect(
      (
        await request(app)
          .post('/api/v1/auth/otp/verify')
          .send({ phone: c.user.phoneE164, purpose: 'reauth', code })
      ).body.code,
    ).toBe('OTP_PURPOSE_NOT_ALLOWED');
    expect((await c.me('post', '/exports', { otp: code })).status).toBe(202);
    expect((await c.me('post', '/exports', { otp: code })).status).toBe(400); // used up
    expect(
      (
        await request(app)
          .post('/api/v1/auth/otp/request')
          .send({ phone: c.user.phoneE164, purpose: 'reauth' })
      ).status,
    ).toBe(401);
  });
});

describe('privacy · DEV_SKIP_PHONE_OTP', () => {
  it('confirming an export still needs the real SMS code', async () => {
    const c = await person();
    const devApp = infra.makeApp({ auth: { ...testConfig().auth, skipPhoneOtp: true } });
    infra.deps.sms.sent.length = 0;
    const ask = await request(devApp)
      .post('/api/v1/auth/otp/request')
      .set('Authorization', c.bearer)
      .send({ phone: c.user.phoneE164, purpose: 'reauth' });
    expect(ask.body.codeRequired).toBe(true);
    const code = /\d{6}/.exec(infra.deps.sms.sent.at(-1)!.text)![0];
    const send = (otp: string) =>
      request(devApp).post('/api/v1/me/exports').set('Authorization', c.bearer).send({ otp });
    expect((await send(code === '000000' ? '111111' : '000000')).status).toBe(400);
    expect((await send(code)).status).toBe(202);
  });
});

describe('privacy · masking (D15)', () => {
  it('restaurants see phone and address until 24 h after the end; admins always', async () => {
    const s = await shop();
    const c = await person();
    const { o } = await fx.acceptedDelivery(s);
    const read = async () => (await s.api('get', `/${o.id}`)).body;
    const open = await read();
    expect(open.contact.phone).toMatch(/^\+45\d{8}$/);
    expect(open.address.houseNo).toBeDefined();

    await infra.deps.db
      .update(restaurantOrders)
      .set({ status: 'cancelled_by_restaurant', closedAt: new Date(Date.now() - 23 * 3600_000) })
      .where(eq(restaurantOrders.id, o.id));
    expect((await read()).contact.phone).toMatch(/^\+45\d{8}$/);

    await infra.deps.db
      .update(restaurantOrders)
      .set({ closedAt: new Date(Date.now() - 25 * 3600_000) })
      .where(eq(restaurantOrders.id, o.id));
    const old = await read();
    expect(old.contact.phone).toMatch(/^\+45 •• •• •• \d{2}$/);
    expect(old.address).toEqual({
      street: open.address.street,
      postcode: open.address.postcode,
      city: open.address.city,
    });
    expect(old.note).toBeNull();
    const list = await s.api('get', `?status=history`);
    const inList = (list.body.items ?? []).find((x: { id: string }) => x.id === o.id);
    if (inList) expect(inList.contact.phone).toMatch(/••/);

    const admin = await fx.user('privacy-admin');
    const adminView = await request(app)
      .get(`/api/v1/admin/checkouts/${o.checkoutId}`)
      .set('Authorization', await fx.bearerFor(admin.id, 'support'));
    expect(adminView.status).toBe(200);
    expect(adminView.body.orders[0].contact.phone).toMatch(/^\+45\d{8}$/);
    void c;
  });
});

describe('privacy · account deletion', () => {
  it('refuses open orders, owners and admins', async () => {
    const s = await shop();
    const c = await person();
    await placeOrder(s, c, 'pickup');
    const res = await c.me('delete', '', { password: PASSWORD });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('ACCOUNT_HAS_OPEN_ORDERS');

    const owner = await request(app)
      .delete('/api/v1/me')
      .set('Authorization', s.staff.owner.bearer)
      .send({ password: 'whatever' });
    expect(owner.status).toBe(403); // no password: re-authentication fails first
    await infra.deps.db
      .update(users)
      .set({ passwordHash: await hash(PASSWORD) })
      .where(eq(users.id, s.staff.owner.id));
    const owner2 = await request(app)
      .delete('/api/v1/me')
      .set('Authorization', s.staff.owner.bearer)
      .send({ password: PASSWORD });
    expect(owner2.body.code).toBe('ACCOUNT_IS_OWNER');

    const a = await person();
    await infra.deps.db
      .insert(adminUsers)
      .values({ userId: a.user.id, role: 'support', totpSecretEnc: 'x' });
    expect((await a.me('delete', '', { password: PASSWORD })).body.code).toBe('ACCOUNT_IS_ADMIN');
  });

  it('closes the account and leaves no trace outside the kept records', async () => {
    const s = await shop();
    const c = await person();
    const o = await completedPickup(s, c, `Bank på hos ${c.lastName}`);
    // A guest checkout with the same verified phone is theirs too.
    const guest = fx.client({ guestPhone: c.user.phoneE164! });
    const g = await completedPickup(s, guest, undefined);
    await infra.deps.db
      .insert(postcodes)
      .values({ code: '5000', name: 'Odense C' })
      .onConflictDoNothing();
    await infra.deps.db.insert(customerAddresses).values({
      customerId: c.user.id,
      label: c.lastName,
      darId: uuidv7(),
      street: 'Hemmeligvej',
      houseNo: '7',
      postcode: '5000',
      city: 'Odense C',
      location: { lat: 55.4, lng: 10.39 },
      instructions: `Spørg efter ${c.lastName}`,
    });
    await infra.deps.db.insert(notifications).values({
      eventKey: `test:${uuidv7()}`,
      userId: c.user.id,
      recipient: c.user.email!,
      channel: 'email',
      templateKey: 'checkout.confirmation',
      locale: 'da',
      payload: { name: c.lastName },
    });
    await c.me('put', '/consents', { analytics: true, version: 'v1' });

    // The scan finds them before (so an empty result afterwards means something).
    expect(await traces(c.lastName)).toEqual(
      expect.arrayContaining([
        'users.last_name',
        'restaurant_orders.note',
        'customer_addresses.instructions',
        'notifications.payload',
      ]),
    );
    expect((await c.me('delete', '', { password: 'nope' })).status).toBe(403);
    const del = await c.me('delete', '', { password: PASSWORD });
    expect(del.status, JSON.stringify(del.body)).toBe(204);

    const [u] = await infra.deps.db.select().from(users).where(eq(users.id, c.user.id));
    expect(u).toMatchObject({
      status: 'deleted',
      email: null,
      phoneE164: null,
      passwordHash: null,
      firstName: DELETED_NAME,
      lastName: null,
    });
    const [req] = await infra.deps.db
      .select()
      .from(deletionRequests)
      .where(eq(deletionRequests.userId, c.user.id));
    expect(req).toMatchObject({ method: 'password' });
    expect(req!.completedAt).not.toBeNull();

    // Sign-in is refused; the restaurant keeps the order for its books.
    const login = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: c.user.email, password: PASSWORD });
    expect(login.status).toBe(401);
    const kept = await orderRow(o.id);
    expect(kept).toMatchObject({ status: 'completed', note: null });
    expect(kept.totalOre).toBeGreaterThan(0);
    expect(kept.contact).toEqual({ name: DELETED_NAME, phone: '' });
    const staffView = (await s.api('get', `/${o.id}`)).body;
    expect(staffView.contact.name).toBe(DELETED_NAME);
    expect(staffView.items).toHaveLength(1);
    const [guestCheckout] = await infra.deps.db
      .select()
      .from(checkouts)
      .where(eq(checkouts.id, g.checkoutId));
    expect(guestCheckout!.contactPhone).toBe('');
    expect(
      await infra.deps.db.select().from(consents).where(eq(consents.userId, c.user.id)),
    ).toHaveLength(1); // proof of consent, no personal data

    // Nothing left that identifies them, except the records the registry keeps.
    for (const needle of [c.lastName, c.user.email!, c.user.phoneE164!]) {
      const left = (await traces(needle)).filter((loc) => !KEPT.has(loc.split('.')[0]!));
      expect(left, needle).toEqual([]);
    }
    expect((await c.me('delete', '', { password: PASSWORD })).status).toBe(401);
  });
});

describe('privacy · retention sweep', () => {
  it('anonymises old guest checkouts, deletes old messages and events, finishes deletions', async () => {
    const s = await shop();
    const guestPhone = fx.phone();
    const guest = fx.client({ guestPhone });
    const g = await completedPickup(s, guest, 'Gammel note');
    const longAgo = new Date(Date.now() - 400 * 86_400_000);
    await infra.deps.db
      .update(checkouts)
      .set({ createdAt: longAgo })
      .where(eq(checkouts.id, g.checkoutId));
    const [old] = await infra.deps.db
      .insert(notifications)
      .values({
        eventKey: `test:${uuidv7()}`,
        recipient: guestPhone,
        channel: 'sms',
        templateKey: 'checkout.confirmation',
        locale: 'da',
        payload: {},
        createdAt: longAgo,
      })
      .returning();
    const [event] = await infra.deps.db
      .insert(outbox)
      .values({
        aggregate: 'test',
        aggregateId: 'x',
        eventType: 'test.old',
        payload: {},
        status: 'published', // F30: a published event carries its status too
        publishedAt: longAgo,
      })
      .returning();
    // A deletion that stopped half-way (account closed, data not yet anonymised).
    const c = await person();
    await infra.deps.db.update(users).set({ status: 'deleted' }).where(eq(users.id, c.user.id));
    await infra.deps.db
      .insert(deletionRequests)
      .values({ userId: c.user.id, method: 'password', requestedAt: longAgo });

    const r = await runRetentionSweep(infra.deps.db);
    expect(r.guestCheckouts).toBeGreaterThanOrEqual(1);
    expect(r.anonymised).toBeGreaterThanOrEqual(1);
    const [gc] = await infra.deps.db.select().from(checkouts).where(eq(checkouts.id, g.checkoutId));
    expect(gc).toMatchObject({ contactPhone: '', contact: { name: DELETED_NAME, phone: '' } });
    const orders = await infra.deps.db
      .select()
      .from(restaurantOrders)
      .where(eq(restaurantOrders.checkoutId, g.checkoutId));
    expect(orders[0]).toMatchObject({ note: null, status: 'completed' });
    expect(
      await infra.deps.db.select().from(notifications).where(eq(notifications.id, old!.id)),
    ).toEqual([]);
    expect(await infra.deps.db.select().from(outbox).where(eq(outbox.id, event!.id))).toEqual([]);
    const [u] = await infra.deps.db.select().from(users).where(eq(users.id, c.user.id));
    expect(u!.email).toBeNull();

    // Recent guest checkouts are untouched.
    const fresh = await completedPickup(s, fx.client({ guestPhone: fx.phone() }));
    await runRetentionSweep(infra.deps.db);
    const [fc] = await infra.deps.db
      .select()
      .from(checkouts)
      .where(eq(checkouts.id, fresh.checkoutId));
    expect(fc!.contactPhone).not.toBe('');
  });
});

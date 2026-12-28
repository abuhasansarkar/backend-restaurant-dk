import { randomInt } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import type { Express } from 'express';
import request from 'supertest';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { auditLogs } from '../../src/models/audit.js';
import { merchants, restaurants, type StaffRole } from '../../src/models/merchants.js';
import { posDevices } from '../../src/models/onboarding.js';
import { outbox } from '../../src/models/platform.js';
import { users } from '../../src/models/users.js';
import { createAccessService, type AccessService } from '../../src/services/access.service.js';
import {
  createMembershipService,
  type MembershipService,
} from '../../src/services/membership.service.js';
import { runAutoResume } from '../../src/services/restaurant-profile.service.js';
import { createTokenService } from '../../src/services/token.service.js';
import { addDays, toCopenhagenParts } from '../../src/utils/time.js';
import { insertReadyLogo } from '../helpers/media-fixtures.js';
import { insertPublishableItem } from '../helpers/menu-fixtures.js';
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
const today = () => toCopenhagenParts(new Date()).date;

async function createUser(label: string) {
  const [user] = await infra.deps.db
    .insert(users)
    .values({ email: `${label}-${Date.now()}-${seq++}@example.dk`, firstName: label })
    .returning();
  return user!;
}

async function bearer(userId: string) {
  return `Bearer ${await tokens.signAccess({ userId, sessionId: uuidv7(), mfa: false })}`;
}

/** A verified merchant with a verified terminal, one draft restaurant, an owner and one person per role. */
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
    serialNo: `SN-${name}-${seq++}`.toUpperCase(),
    invoiceNo: 'INV-1',
    status: 'verified',
    matchResult: 'match',
  });
  const [r] = await infra.deps.db
    .insert(restaurants)
    .values({ merchantId: merchant!.id, name, slug: `tmp-${seq++}` })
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
  const base = `/api/v1/merchant/restaurants/${r!.id}`;
  return { merchant: merchant!, restaurant: r!, owner: await bearer(owner.id), staff, base };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

const ALL_DAY = [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({
  weekday,
  opensAt: '00:00',
  closesAt: '24:00',
}));

/** Logo, address, pin and round-the-clock hours, then go live. */
async function makeLive(f: Fixture) {
  await insertReadyLogo(infra.deps.db, f.restaurant.id);
  await insertPublishableItem(infra.deps.db, f.restaurant.id);
  const patch = await request(app)
    .patch(f.base)
    .set('Authorization', f.owner)
    .send({
      address: { street: 'Vestergade 3', postcode: '8000', city: 'Aarhus C' },
      location: { lat: 56.1566, lng: 10.2039 },
    });
  expect(patch.status).toBe(200);
  // F10: delivery is only offered (status, delivery-only) with an active zone.
  const zone = await request(app)
    .post(`${f.base}/delivery-zones`)
    .set('Authorization', f.owner)
    .send({ kind: 'radius', name: 'Aarhus', radiusM: 5000, deliveryFeeOre: 2900 });
  expect(zone.status).toBe(201);
  const hours = await request(app)
    .put(`${f.base}/opening-hours`)
    .set('Authorization', f.owner)
    .send({ intervals: ALL_DAY });
  expect(hours.status).toBe(200);
  const live = await request(app).post(`${f.base}/go-live`).set('Authorization', f.owner);
  expect(live.body.status).toBe('live');
  return patch.body.slug as string;
}

const events = async (restaurantId: string, eventType: string) =>
  infra.deps.db
    .select()
    .from(outbox)
    .where(and(eq(outbox.aggregateId, restaurantId), eq(outbox.eventType, eventType)));

// ---------- tests ----------

describe('profile', () => {
  it('returns defaults, updates fields, regenerates the slug while draft, audits', async () => {
    const f = await fixture('Profile Pizza');
    const get = await request(app).get(f.base).set('Authorization', f.staff.driver);
    expect(get.status).toBe(200);
    expect(get.body).toMatchObject({
      status: 'draft',
      deliveryEnabled: true,
      pickupEnabled: true,
      prepMinutes: 20,
      lastOrderMinutes: 15,
      address: null,
      location: null,
      cuisines: [],
      openingHours: [],
      computedStatus: { state: 'hidden' },
    });

    const res = await request(app)
      .patch(f.base)
      .set('Authorization', f.staff.manager)
      .send({
        name: 'Pizza Roma',
        descriptionDa: 'Stenovnspizza',
        phone: '86 12 34 56',
        address: { street: 'Vestergade 3', postcode: '8000', city: 'Aarhus C' },
        location: { lat: 56.1566, lng: 10.2039 },
        cuisines: ['pizza', 'italian'],
        lastOrderMinutes: 30,
      });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      name: 'Pizza Roma',
      slug: 'pizza-roma-aarhus-c',
      phone: '+4586123456',
      location: { lat: 56.1566, lng: 10.2039 },
      lastOrderMinutes: 30,
    });
    expect(res.body.cuisines.map((c: { code: string }) => c.code).sort()).toEqual([
      'italian',
      'pizza',
    ]);

    // A second restaurant with the same name + city gets the next free slug.
    const g = await fixture('Other Pizza');
    const dup = await request(app)
      .patch(g.base)
      .set('Authorization', g.owner)
      .send({
        name: 'Pizza Roma',
        address: { street: 'Algade 1', postcode: '8000', city: 'Aarhus C' },
      });
    expect(dup.body.slug).toBe('pizza-roma-aarhus-c-2');
    // Saving its own name again keeps its slug.
    const same = await request(app)
      .patch(g.base)
      .set('Authorization', g.owner)
      .send({ name: 'Pizza Roma' });
    expect(same.body.slug).toBe('pizza-roma-aarhus-c-2');

    const [log] = await infra.deps.db
      .select()
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.restaurantId, f.restaurant.id),
          eq(auditLogs.action, 'restaurant.updated'),
        ),
      );
    expect(log!.after).toMatchObject({
      name: 'Pizza Roma',
      slug: 'pizza-roma-aarhus-c',
      cuisines: ['italian', 'pizza'],
    });
    expect(log!.before).toMatchObject({ name: 'Profile Pizza', cuisines: [] });
    const [event] = await events(f.restaurant.id, 'restaurant.updated');
    expect(event!.payload).toMatchObject({
      slug: 'pizza-roma-aarhus-c',
      previousSlug: f.restaurant.slug,
    });

    // The access cache picked up the new name.
    const me = await request(app).get('/api/v1/merchant/me').set('Authorization', f.owner);
    expect(me.body.restaurants[0]).toMatchObject({
      name: 'Pizza Roma',
      slug: 'pizza-roma-aarhus-c',
    });
  });

  it('rejects bad input with specific codes', async () => {
    const f = await fixture('Bad Input');
    const patch = (body: object, auth = f.owner) =>
      request(app).patch(f.base).set('Authorization', auth).send(body);

    expect((await patch({ phone: '000000' })).body.code).toBe('PHONE_INVALID');
    expect((await patch({ cuisines: ['pizza', 'martian'] })).body).toMatchObject({
      code: 'UNKNOWN_CUISINE',
      cuisines: ['martian'],
    });
    expect((await patch({ cuisines: ['a', 'b', 'c', 'd'] })).body.code).toBe('VALIDATION_FAILED');
    expect((await patch({ location: { lat: 48.85, lng: 2.35 } })).body.code).toBe(
      'VALIDATION_FAILED',
    ); // Paris
    expect((await patch({ descriptionDa: 'x'.repeat(1001) })).body.code).toBe('VALIDATION_FAILED');
    expect((await patch({})).body.code).toBe('VALIDATION_FAILED');
    expect((await patch({ slug: 'my-own' })).body.code).toBe('VALIDATION_FAILED');
    // Cashiers and kitchen cannot edit the profile.
    expect((await patch({ name: 'Nope' }, f.staff.cashier)).status).toBe(403);

    // With a geocoded point (F09), the pin may move at most 200 m.
    await infra.deps.db
      .update(restaurants)
      .set({ geocodedLocation: { lat: 55.6761, lng: 12.5683 } })
      .where(eq(restaurants.id, f.restaurant.id));
    const far = await patch({ location: { lat: 55.6761, lng: 12.5733 } }); // ~315 m east
    expect(far.body).toMatchObject({ code: 'PIN_TOO_FAR', maxMeters: 200 });
    expect((await patch({ location: { lat: 55.6771, lng: 12.5683 } })).status).toBe(200); // ~111 m
  });

  it('freezes the slug and requires address + a service once live', async () => {
    const f = await fixture('Live Rules');
    const slug = await makeLive(f);
    const patch = (body: object) =>
      request(app).patch(f.base).set('Authorization', f.owner).send(body);
    const renamed = await patch({
      name: 'Renamed Place',
      address: { street: 'Ny Vej 1', postcode: '8000', city: 'Aarhus C' },
    });
    expect(renamed.body).toMatchObject({ name: 'Renamed Place', slug });
    expect((await patch({ deliveryEnabled: false, pickupEnabled: false })).body.code).toBe(
      'NO_SERVICE_ENABLED',
    );
    expect((await patch({ address: null })).body.code).toBe('ADDRESS_REQUIRED');
    expect((await patch({ pickupEnabled: false })).status).toBe(200);
  });
});

describe('opening hours and go-live checks', () => {
  it('replaces the week atomically, rejects overlaps, and feeds the go-live checklist', async () => {
    const f = await fixture('Hours Grill');
    const check = async () =>
      (await request(app).get(`${f.base}/go-live-check`).set('Authorization', f.owner)).body;
    expect((await check()).blockers).toEqual([
      'NO_OPENING_HOURS',
      'NO_ADDRESS',
      'NO_LOGO',
      'NO_MENU_ITEMS',
    ]);

    const put = (intervals: object[], auth = f.staff.manager) =>
      request(app).put(`${f.base}/opening-hours`).set('Authorization', auth).send({ intervals });
    const overlap = await put([
      { weekday: 5, opensAt: '17:00', closesAt: '02:00' },
      { weekday: 6, service: 'pickup', opensAt: '01:00', closesAt: '03:00' },
    ]);
    expect(overlap.status).toBe(400);
    expect(overlap.body.code).toBe('HOURS_OVERLAP');
    expect((await put([{ weekday: 1, opensAt: '10:00', closesAt: '10:00' }])).body.code).toBe(
      'INVALID_INTERVAL',
    );
    expect((await put([{ weekday: 1, opensAt: '25:00', closesAt: '10:00' }])).body.code).toBe(
      'VALIDATION_FAILED',
    );
    expect(
      (await put([{ weekday: 1, opensAt: '10:00', closesAt: '12:00' }], f.staff.cashier)).status,
    ).toBe(403);

    const ok = await put([
      { weekday: 2, opensAt: '11:00', closesAt: '21:30' },
      { weekday: 1, service: 'delivery', opensAt: '17:00', closesAt: '02:00' },
      { weekday: 1, service: 'pickup', opensAt: '11:00', closesAt: '14:00' },
    ]);
    expect(ok.status).toBe(200);
    expect(ok.body.intervals).toEqual([
      { weekday: 1, service: 'pickup', opensAt: '11:00', closesAt: '14:00' },
      { weekday: 1, service: 'delivery', opensAt: '17:00', closesAt: '02:00' },
      { weekday: 2, service: 'all', opensAt: '11:00', closesAt: '21:30' },
    ]);
    const get = await request(app)
      .get(`${f.base}/opening-hours`)
      .set('Authorization', f.staff.kitchen);
    expect(get.body.intervals).toHaveLength(3);
    // Replacing the week drops the old rows.
    await put([{ weekday: 3, opensAt: '12:00', closesAt: '22:00' }]);
    expect(
      (await request(app).get(`${f.base}/opening-hours`).set('Authorization', f.owner)).body
        .intervals,
    ).toEqual([{ weekday: 3, service: 'all', opensAt: '12:00', closesAt: '22:00' }]);

    await request(app)
      .patch(f.base)
      .set('Authorization', f.owner)
      .send({ deliveryEnabled: false, pickupEnabled: false });
    expect((await check()).blockers).toEqual([
      'NO_ADDRESS',
      'NO_SERVICE_ENABLED',
      'NO_LOGO',
      'NO_MENU_ITEMS',
    ]);
    await insertReadyLogo(infra.deps.db, f.restaurant.id);
    await insertPublishableItem(infra.deps.db, f.restaurant.id);
    await request(app)
      .patch(f.base)
      .set('Authorization', f.owner)
      .send({
        pickupEnabled: true,
        address: { street: 'Algade 1', postcode: '4000', city: 'Roskilde' },
        location: { lat: 55.6415, lng: 12.0803 },
      });
    expect(await check()).toEqual({ status: 'draft', canGoLive: true, blockers: [] });

    const live = await request(app).post(`${f.base}/go-live`).set('Authorization', f.owner);
    expect(live.body.status).toBe('live');
    const empty = await put([]);
    expect(empty.body.code).toBe('OPENING_HOURS_REQUIRED');
  });
});

describe('special hours', () => {
  it('adds, validates, lists and deletes per restaurant', async () => {
    const f = await fixture('Special Cafe');
    const other = await fixture('Other Cafe');
    const date = addDays(today(), 10);
    const post = (body: object, fx = f) =>
      request(app)
        .post(`${fx.base}/special-hours`)
        .set('Authorization', fx.staff.manager)
        .send(body);

    const closed = await post({ date, closed: true, note: 'Juleaften' });
    expect(closed.status).toBe(201);
    expect(closed.body).toMatchObject({
      date,
      service: 'all',
      closed: true,
      opensAt: null,
      note: 'Juleaften',
    });
    expect(
      (await post({ date, service: 'pickup', opensAt: '10:00', closesAt: '12:00' })).body.code,
    ).toBe('SPECIAL_HOURS_CONFLICT');
    const second = addDays(today(), 11);
    expect((await post({ date: second, opensAt: '10:00', closesAt: '14:00' })).status).toBe(201);
    expect((await post({ date: second, opensAt: '13:00', closesAt: '16:00' })).body.code).toBe(
      'HOURS_OVERLAP',
    );
    expect((await post({ date: addDays(today(), -1), closed: true })).body.code).toBe(
      'INVALID_DATE',
    );
    expect((await post({ date: addDays(today(), 400), closed: true })).body.code).toBe(
      'INVALID_DATE',
    );
    expect((await post({ date, opensAt: '10:00' })).body.code).toBe('VALIDATION_FAILED');
    expect(
      (await post({ date, closed: true, opensAt: '10:00', closesAt: '12:00' })).body.code,
    ).toBe('VALIDATION_FAILED');

    const list = await request(app)
      .get(`${f.base}/special-hours`)
      .set('Authorization', f.staff.driver);
    expect(list.body.items.map((i: { date: string }) => i.date)).toEqual([date, second]);

    // Another restaurant's id is 404, even with the right path shape.
    const foreign = await request(app)
      .delete(`${other.base}/special-hours/${closed.body.id}`)
      .set('Authorization', other.owner);
    expect(foreign.status).toBe(404);
    const del = await request(app)
      .delete(`${f.base}/special-hours/${closed.body.id}`)
      .set('Authorization', f.owner);
    expect(del.status).toBe(204);
    expect(
      (await request(app).get(`${f.base}/special-hours`).set('Authorization', f.owner)).body.items,
    ).toHaveLength(1);
  });
});

describe('pause, resume and prep time', () => {
  it('pauses a live restaurant, shows it publicly, resumes, and auto-resumes', async () => {
    const f = await fixture('Busy Burger');
    const pause = (body: object, auth = f.staff.cashier) =>
      request(app).post(`${f.base}/pause`).set('Authorization', auth).send(body);
    expect((await pause({ minutes: 30 })).body.code).toBe('RESTAURANT_NOT_LIVE');
    const slug = await makeLive(f);

    expect((await pause({ minutes: 30 }, f.staff.kitchen)).status).toBe(403);
    expect((await pause({ minutes: 2 })).body.code).toBe('VALIDATION_FAILED');
    expect((await pause({ minutes: 30, until: new Date().toISOString() })).body.code).toBe(
      'VALIDATION_FAILED',
    );
    expect(
      (await pause({ until: new Date(Date.now() + 13 * 3600_000).toISOString() })).body.code,
    ).toBe('INVALID_PAUSE');

    const publicGet = () => request(app).get(`/api/v1/restaurants/${slug}`);
    expect((await publicGet()).body.status.state).toBe('open');

    const paused = await pause({ minutes: 30, reason: 'Kitchen overloaded' });
    expect(paused.status).toBe(200);
    expect(paused.body).toMatchObject({ status: 'live', pauseReason: 'Kitchen overloaded' });
    const pub = await publicGet();
    expect(pub.body.status).toMatchObject({
      state: 'paused',
      pausedUntil: paused.body.pausedUntil,
    });
    expect(pub.body.status.delivery).toMatchObject({ open: true, acceptingOrders: false });
    expect(pub.body).not.toHaveProperty('pauseReason');
    expect((await events(f.restaurant.id, 'restaurant.paused')).length).toBe(1);

    const resumed = await request(app)
      .post(`${f.base}/resume`)
      .set('Authorization', f.staff.cashier);
    expect(resumed.body).toMatchObject({ status: 'live', pausedUntil: null });
    expect((await publicGet()).body.status.state).toBe('open');
    expect((await events(f.restaurant.id, 'restaurant.resumed')).length).toBe(1);

    // Expired pause: computed as open right away, cleared by the job with a "resumed" event.
    await infra.deps.db
      .update(restaurants)
      .set({ pausedUntil: new Date(Date.now() - 1000), pauseReason: 'x' })
      .where(eq(restaurants.id, f.restaurant.id));
    expect((await publicGet()).body.status.state).toBe('open');
    expect(await runAutoResume(infra.deps.db)).toBeGreaterThanOrEqual(1);
    const [row] = await infra.deps.db
      .select()
      .from(restaurants)
      .where(eq(restaurants.id, f.restaurant.id));
    expect(row!.pausedUntil).toBeNull();
    const auto = await events(f.restaurant.id, 'restaurant.resumed');
    expect(auto.map((e) => e.payload)).toContainEqual(expect.objectContaining({ automatic: true }));

    const audits = (
      await infra.deps.db
        .select()
        .from(auditLogs)
        .where(eq(auditLogs.restaurantId, f.restaurant.id))
    ).map((a) => a.action);
    expect(audits).toEqual(expect.arrayContaining(['restaurant.paused', 'restaurant.resumed']));
  });

  it('a restaurant in status "paused" resumes only when the go-live checks pass', async () => {
    const f = await fixture('Grace Pita');
    await makeLive(f);
    await infra.deps.db
      .update(restaurants)
      .set({ status: 'paused' })
      .where(eq(restaurants.id, f.restaurant.id));
    await infra.deps.db
      .update(posDevices)
      .set({ status: 'inactive' })
      .where(eq(posDevices.merchantId, f.merchant.id));
    await access.invalidateMerchant(f.merchant.id);

    const blocked = await request(app).post(`${f.base}/resume`).set('Authorization', f.owner);
    expect(blocked.body).toMatchObject({
      code: 'GO_LIVE_BLOCKED',
      blockers: ['NO_VERIFIED_POS'],
    });
    expect(
      (
        await request(app)
          .post(`${f.base}/pause`)
          .set('Authorization', f.owner)
          .send({ minutes: 10 })
      ).body.code,
    ).toBe('RESTAURANT_NOT_LIVE');

    await infra.deps.db
      .update(posDevices)
      .set({ status: 'verified' })
      .where(eq(posDevices.merchantId, f.merchant.id));
    const ok = await request(app).post(`${f.base}/resume`).set('Authorization', f.owner);
    expect(ok.body.status).toBe('live');
    const me = await request(app).get('/api/v1/merchant/me').set('Authorization', f.owner);
    expect(me.body.restaurants[0].status).toBe('live');
  });

  it('sets the prep time within 5–120 minutes', async () => {
    const f = await fixture('Prep Sushi');
    const set = (minutes: number, auth = f.staff.cashier) =>
      request(app).patch(`${f.base}/prep-time`).set('Authorization', auth).send({ minutes });
    expect((await set(45)).body.prepMinutes).toBe(45);
    expect((await set(4)).body.code).toBe('VALIDATION_FAILED');
    expect((await set(121)).body.code).toBe('VALIDATION_FAILED');
    expect((await set(30, f.staff.driver)).status).toBe(403);
    expect((await request(app).get(f.base).set('Authorization', f.owner)).body.prepMinutes).toBe(
      45,
    );
  });
});

describe('public endpoints', () => {
  it('serves live restaurants by slug with a short cache, 404 otherwise', async () => {
    const f = await fixture('Public Thai');
    await request(app)
      .patch(f.base)
      .set('Authorization', f.owner)
      .send({ cuisines: ['thai'] });
    const draftSlug = (await request(app).get(f.base).set('Authorization', f.owner)).body
      .slug as string;
    expect((await request(app).get(`/api/v1/restaurants/${draftSlug}`)).status).toBe(404);

    const slug = await makeLive(f);
    await request(app)
      .post(`${f.base}/special-hours`)
      .set('Authorization', f.owner)
      .send({ date: addDays(today(), 3), closed: true, note: 'Ferie' });
    await request(app)
      .post(`${f.base}/special-hours`)
      .set('Authorization', f.owner)
      .send({ date: addDays(today(), 60), closed: true });

    const res = await request(app).get(`/api/v1/restaurants/${slug.toUpperCase()}`);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('public, max-age=5');
    expect(res.body).toMatchObject({
      slug,
      name: 'Public Thai',
      address: { city: 'Aarhus C' },
      cuisines: [{ code: 'thai', nameDa: expect.any(String), nameEn: expect.any(String) }],
      openingHours: expect.arrayContaining([
        { weekday: 1, service: 'all', opensAt: '00:00', closesAt: '24:00' },
      ]),
      status: { state: 'open', delivery: { open: true, acceptingOrders: true } },
    });
    // Only the next 30 days of special hours are public.
    expect(res.body.specialHours.map((s: { note: string | null }) => s.note)).toEqual(['Ferie']);
    for (const key of ['merchantId', 'pauseReason', 'lastOrderMinutes', 'roles', 'permissions']) {
      expect(res.body).not.toHaveProperty(key);
    }

    await infra.deps.db
      .update(restaurants)
      .set({ status: 'suspended' })
      .where(eq(restaurants.id, f.restaurant.id));
    expect((await request(app).get(`/api/v1/restaurants/${slug}`)).status).toBe(404);
  });

  it('lists cuisines', async () => {
    const res = await request(app).get('/api/v1/cuisines');
    expect(res.status).toBe(200);
    expect(res.body.items.length).toBeGreaterThanOrEqual(20);
    expect(res.body.items[0]).toEqual({
      code: expect.any(String),
      nameDa: expect.any(String),
      nameEn: expect.any(String),
      image: null,
    });
  });
});

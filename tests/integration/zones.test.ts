import { randomInt } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import type { Express } from 'express';
import request from 'supertest';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { GeoPoint } from '../../src/models/columns.js';
import { auditLogs } from '../../src/models/audit.js';
import { merchants, restaurants, type StaffRole } from '../../src/models/merchants.js';
import { posDevices } from '../../src/models/onboarding.js';
import { outbox } from '../../src/models/platform.js';
import { users } from '../../src/models/users.js';
import { createAccessService } from '../../src/services/access.service.js';
import {
  createMembershipService,
  type MembershipService,
} from '../../src/services/membership.service.js';
import { goLiveBlockers } from '../../src/services/restaurant-setup.service.js';
import { createTokenService } from '../../src/services/token.service.js';
import { eligibleRestaurants, matchZone } from '../../src/services/zone.service.js';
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

// ---------- geometry helpers ----------

/** Copenhagen City Hall Square. */
const CENTER: GeoPoint = { lat: 55.6761, lng: 12.5683 };
const M_PER_DEG_LAT = 111_320;
/** The point `north` / `east` metres from `p` (good to well under 1 % at these distances). */
const offset = (p: GeoPoint, north: number, east: number): GeoPoint => ({
  lat: p.lat + north / M_PER_DEG_LAT,
  lng: p.lng + east / (M_PER_DEG_LAT * Math.cos((p.lat * Math.PI) / 180)),
});
const pos = (p: GeoPoint) => [p.lng, p.lat];
/** A closed square ring (counter-clockwise) of `half` metres around `c`. */
const squareRing = (c: GeoPoint, half: number) => {
  const sw = offset(c, -half, -half);
  const se = offset(c, -half, half);
  const ne = offset(c, half, half);
  const nw = offset(c, half, -half);
  return [pos(sw), pos(se), pos(ne), pos(nw), pos(sw)];
};
const square = (c: GeoPoint, half: number) => ({
  type: 'Polygon',
  coordinates: [squareRing(c, half)],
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

const bearer = async (userId: string) =>
  `Bearer ${await tokens.signAccess({ userId, sessionId: uuidv7(), mfa: false })}`;

async function fixture(
  name: string,
  opts: { location?: GeoPoint | null; status?: 'draft' | 'live'; pickup?: boolean } = {},
) {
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
    serialNo: `SN-ZONE-${seq++}`,
    invoiceNo: 'I',
    status: 'verified',
    matchResult: 'match',
  });
  const location = opts.location === undefined ? CENTER : opts.location;
  const [r] = await infra.deps.db
    .insert(restaurants)
    .values({
      merchantId: merchant!.id,
      name,
      slug: `zone-${seq++}-${Date.now()}`,
      status: opts.status ?? 'draft',
      pickupEnabled: opts.pickup ?? true,
      ...(location
        ? {
            location,
            addressStreet: 'Rådhuspladsen 1',
            addressPostcode: '1550',
            addressCity: 'København V',
          }
        : {}),
    })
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
  const base = `/api/v1/merchant/restaurants/${r!.id}/delivery-zones`;
  const api = (method: 'get' | 'post' | 'patch' | 'delete', path = '', auth?: string) => {
    const agent = request(app);
    return agent[method](`${base}${path}`).set('Authorization', auth ?? staff.manager);
  };
  const radius = (radiusM: number, extra: Record<string, unknown> = {}) =>
    api('post').send({
      kind: 'radius',
      name: `${radiusM} m`,
      radiusM,
      deliveryFeeOre: 2900,
      ...extra,
    });
  const polygon = (geojson: unknown, extra: Record<string, unknown> = {}) =>
    api('post').send({ kind: 'polygon', name: 'Area', geojson, deliveryFeeOre: 3900, ...extra });
  const test = (p: GeoPoint, auth?: string) => api('post', '/test-point', auth).send(p);
  return { restaurant: r!, merchant: merchant!, staff, api, radius, polygon, test };
}

describe('delivery zones · geometry', () => {
  it('needs the restaurant pin first', async () => {
    const f = await fixture('NoPin', { location: null });
    const res = await f.radius(2000);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('LOCATION_REQUIRED');
  });

  it('radius zone: 64-point circle, area within 1 %, inside/outside by distance', async () => {
    const f = await fixture('Radius');
    const res = await f.radius(1500, { minOrderOre: 10000 });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      kind: 'radius',
      radiusM: 1500,
      deliveryFeeOre: 2900,
      minOrderOre: 10000,
      active: true,
      needsReview: false,
    });
    expect(res.body.geojson.type).toBe('MultiPolygon');
    expect(res.body.vertices).toBe(65); // 64 + closing point
    const expectedKm2 = (Math.PI * 1500 ** 2) / 1e6;
    expect(Math.abs(res.body.areaKm2 - expectedKm2) / expectedKm2).toBeLessThan(0.01);

    for (const [north, east] of [
      [1450, 0],
      [0, -1450],
      [-1000, 1000],
    ] as const) {
      const t = await f.test(offset(CENTER, north, east));
      expect(t.body.delivers, `${north},${east}`).toBe(true);
    }
    for (const [north, east] of [
      [1560, 0],
      [0, 1560],
      [-1110, -1110],
    ] as const) {
      const t = await f.test(offset(CENTER, north, east));
      expect(t.body.delivers, `${north},${east}`).toBe(false);
    }
  });

  it('polygon zone: inside, outside, a vertex and a meridian edge count as inside', async () => {
    const f = await fixture('Square');
    const res = await f.polygon(square(CENTER, 1000));
    expect(res.status).toBe(201);
    expect(res.body.kind).toBe('polygon');
    expect(res.body.radiusM).toBeNull();
    expect(res.body.areaKm2).toBeGreaterThan(3.9);
    expect(res.body.areaKm2).toBeLessThan(4.1);

    expect((await f.test(offset(CENTER, 500, 500))).body.delivers).toBe(true);
    expect((await f.test(offset(CENTER, 1100, 0))).body.delivers).toBe(false);
    // The SW corner, exactly as drawn.
    expect((await f.test(offset(CENTER, -1000, -1000))).body.delivers).toBe(true);
    // Midway along the west edge (a meridian, so the geodesic edge is exact).
    const sw = offset(CENTER, -1000, -1000);
    const nw = offset(CENTER, 1000, -1000);
    expect((await f.test({ lat: (sw.lat + nw.lat) / 2, lng: sw.lng })).body.delivers).toBe(true);
  });

  it('accepts a Feature-wrapped MultiPolygon with a hole', async () => {
    const f = await fixture('Holes');
    const east = offset(CENTER, 0, 4000);
    const res = await f.polygon({
      type: 'Feature',
      properties: {},
      geometry: {
        type: 'MultiPolygon',
        coordinates: [
          [squareRing(CENTER, 1500), squareRing(CENTER, 500).reverse()],
          [squareRing(east, 500)],
        ],
      },
    });
    expect(res.status).toBe(201);
    expect(res.body.geojson.coordinates).toHaveLength(2);
    expect((await f.test(CENTER)).body.delivers).toBe(false); // in the hole
    expect((await f.test(offset(CENTER, 1000, 0))).body.delivers).toBe(true); // in the ring
    expect((await f.test(east)).body.delivers).toBe(true); // second polygon
    expect((await f.test(offset(CENTER, 0, 2500))).body.delivers).toBe(false); // between
  });

  it('refuses a self-intersecting shape with the reason, without repairing it', async () => {
    const f = await fixture('Bowtie');
    const a = offset(CENTER, -1000, -1000);
    const b = offset(CENTER, 1000, 1000);
    const c = offset(CENTER, -1000, 1000);
    const d = offset(CENTER, 1000, -1000);
    const res = await f.polygon({
      type: 'Polygon',
      coordinates: [[pos(a), pos(b), pos(c), pos(d), pos(a)]],
    });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('ZONE_GEOMETRY_INVALID');
    expect(res.body.reason).toMatch(/self-intersection/i);
    expect((await f.api('get')).body.items).toHaveLength(0);
  });

  it('validates GeoJSON before PostGIS: open ring, outside Denmark, [lat, lng] order', async () => {
    const f = await fixture('Shapes');
    const ring = squareRing(CENTER, 1000);
    const open = await f.polygon({ type: 'Polygon', coordinates: [ring.slice(0, 4)] });
    expect(open.status).toBe(400);
    expect(open.body.code).toBe('VALIDATION_FAILED');
    const swapped = await f.polygon({
      type: 'Polygon',
      coordinates: [ring.map(([lng, lat]) => [lat, lng])],
    });
    expect(swapped.status).toBe(400);
    const point = await f.polygon({ type: 'Point', coordinates: pos(CENTER) });
    expect(point.status).toBe(400);
  });

  it('size and distance limits', async () => {
    const f = await fixture('Limits');
    const huge = await f.polygon(square(CENTER, 25_000)); // 2,500 km²
    expect(huge.status).toBe(400);
    expect(huge.body.code).toBe('ZONE_TOO_LARGE');
    const far = await f.polygon(square(offset(CENTER, 0, 35_000), 1000));
    expect(far.status).toBe(400);
    expect(far.body.code).toBe('ZONE_TOO_FAR');
    // Not containing the restaurant but within 20 km is fine (e.g. a separate town).
    const near = await f.polygon(square(offset(CENTER, 0, 15_000), 1000));
    expect(near.status).toBe(201);
    const tooSmall = await f.radius(100);
    expect(tooSmall.status).toBe(400);
  });

  it('simplifies a detailed drawing to at most 500 vertices', async () => {
    const f = await fixture('Detailed');
    const n = 2000;
    const ring = Array.from({ length: n }, (_, i) => {
      const a = (2 * Math.PI * i) / n;
      return pos(offset(CENTER, 2000 * Math.sin(a), 2000 * Math.cos(a)));
    });
    ring.push(ring[0]!);
    const res = await f.polygon({ type: 'Polygon', coordinates: [ring] });
    expect(res.status).toBe(201);
    expect(res.body.vertices).toBeLessThanOrEqual(500);
    expect(res.body.vertices).toBeGreaterThan(20);
    expect(Math.abs(res.body.areaKm2 - Math.PI * 4) / (Math.PI * 4)).toBeLessThan(0.01);
  });
});

describe('delivery zones · rules', () => {
  it('overlaps: the lowest priority wins; re-prioritising flips the match', async () => {
    const f = await fixture('Rings');
    const inner = await f.radius(2000, { name: 'Inner', deliveryFeeOre: 2900 });
    const outer = await f.radius(5000, { name: 'Outer', deliveryFeeOre: 4900 });
    expect(inner.body.priority).toBe(0);
    expect(outer.body.priority).toBe(1);

    const near = offset(CENTER, 1000, 0);
    const far = offset(CENTER, 4000, 0);
    expect((await matchZone(infra.deps.db, f.restaurant.id, near))?.name).toBe('Inner');
    expect((await matchZone(infra.deps.db, f.restaurant.id, far))?.name).toBe('Outer');
    const t = await f.test(near);
    expect(t.body.match.name).toBe('Inner');
    expect(t.body.covering.map((z: { name: string }) => z.name)).toEqual(['Inner', 'Outer']);

    await f.api('patch', `/${outer.body.id}`).send({ priority: 0 }).expect(200);
    await f.api('patch', `/${inner.body.id}`).send({ priority: 5 }).expect(200);
    expect((await matchZone(infra.deps.db, f.restaurant.id, near))?.name).toBe('Outer');

    // Inactive zones never match, but test-point still lists them.
    await f.api('post', `/${outer.body.id}/deactivate`).expect(200);
    expect((await matchZone(infra.deps.db, f.restaurant.id, near))?.name).toBe('Inner');
    const t2 = await f.test(far);
    expect(t2.body.delivers).toBe(false);
    expect(t2.body.covering[0]).toMatchObject({ name: 'Outer', active: false });

    const list = await f.api('get');
    expect(list.body.items.map((z: { name: string }) => z.name)).toEqual(['Outer', 'Inner']);
  });

  it('50 fixture points get the right zone and fee (F10 acceptance)', async () => {
    const f = await fixture('Fifty');
    await f.radius(2000, { name: 'Inner', deliveryFeeOre: 2900 }).expect(201);
    await f.radius(5000, { name: 'Outer', deliveryFeeOre: 4900 }).expect(201);
    // A separate polygon 7–9 km east of the restaurant, with its own price.
    const east = offset(CENTER, 0, 8000);
    await f.polygon(square(east, 1000), { name: 'Harbour', priority: 0 }).expect(201);
    const cases: { point: GeoPoint; fee: number | null }[] = [];
    // 10 bearings × 4 distances clear of the circle edges (64-gon: inner radius ≥ 99.88 %).
    for (let i = 0; i < 10; i++) {
      const a = (2 * Math.PI * i) / 10 + 0.1;
      for (const [d, fee] of [
        [300, 2900],
        [1900, 2900],
        [2100, 4900],
        [4900, 4900],
      ] as const) {
        cases.push({ point: offset(CENTER, d * Math.sin(a), d * Math.cos(a)), fee });
      }
    }
    // 5 inside the harbour square …
    for (const [n, e] of [
      [0, 0],
      [600, 600],
      [-600, 600],
      [600, -600],
      [-900, -900],
    ] as const) {
      cases.push({ point: offset(east, n, e), fee: 3900 });
    }
    // … and 5 outside everything.
    for (const [n, e] of [
      [5200, 0],
      [-5200, 0],
      [0, -5200],
      [0, 10_000],
      [4000, 4000],
    ] as const) {
      cases.push({ point: offset(CENTER, n, e), fee: null });
    }
    expect(cases).toHaveLength(50);
    const got = await Promise.all(
      cases.map(
        async (c) =>
          (await matchZone(infra.deps.db, f.restaurant.id, c.point))?.deliveryFeeOre ?? null,
      ),
    );
    expect(got).toEqual(cases.map((c) => c.fee));
  });

  it('update: new radius, kind is fixed, redraw clears needs-review', async () => {
    const f = await fixture('Update');
    const z = await f.radius(2000);
    const bigger = await f
      .api('patch', `/${z.body.id}`)
      .send({ radiusM: 3000, deliveryFeeOre: 3500 });
    expect(bigger.status).toBe(200);
    expect(bigger.body).toMatchObject({ radiusM: 3000, deliveryFeeOre: 3500 });
    expect(bigger.body.areaKm2).toBeGreaterThan(z.body.areaKm2 * 2);
    const wrong = await f.api('patch', `/${z.body.id}`).send({ geojson: square(CENTER, 1000) });
    expect(wrong.status).toBe(400);
    expect(wrong.body.code).toBe('ZONE_KIND_MISMATCH');
    const empty = await f.api('patch', `/${z.body.id}`).send({});
    expect(empty.status).toBe(400);
  });

  it('at most 10 zones per restaurant', async () => {
    const f = await fixture('Many');
    for (let i = 0; i < 10; i++) await f.radius(1000 + i * 100).expect(201);
    const res = await f.radius(5000);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('ZONE_LIMIT_REACHED');
  });

  it('a live delivery-only restaurant keeps at least one active zone', async () => {
    const f = await fixture('LastZone', { status: 'live', pickup: false });
    const a = await f.radius(2000);
    const b = await f.radius(4000);
    await f.api('post', `/${b.body.id}/deactivate`).expect(200);
    const off = await f.api('post', `/${a.body.id}/deactivate`);
    expect(off.status).toBe(409);
    expect(off.body.code).toBe('NO_DELIVERY_ZONE_OR_PICKUP');
    expect((await f.api('delete', `/${a.body.id}`)).status).toBe(409);
    // The inactive one can go.
    await f.api('delete', `/${b.body.id}`).expect(204);

    // With pickup on, the last zone can be switched off …
    const restaurantUrl = `/api/v1/merchant/restaurants/${f.restaurant.id}`;
    await request(app)
      .patch(restaurantUrl)
      .set('Authorization', f.staff.manager)
      .send({ pickupEnabled: true })
      .expect(200);
    await f.api('post', `/${a.body.id}/deactivate`).expect(200);
    // … but then pickup cannot be turned off again.
    const pickupOff = await request(app)
      .patch(restaurantUrl)
      .set('Authorization', f.staff.manager)
      .send({ pickupEnabled: false });
    expect(pickupOff.status).toBe(409);
    expect(pickupOff.body.code).toBe('NO_DELIVERY_ZONE_OR_PICKUP');
  });

  it('go-live: delivery-only needs an active zone', async () => {
    const f = await fixture('GoLive', { pickup: false });
    const load = async () =>
      (
        await infra.deps.db.select().from(restaurants).where(eq(restaurants.id, f.restaurant.id))
      )[0]!;
    expect(await goLiveBlockers(infra.deps.db, await load())).toContain(
      'NO_DELIVERY_ZONE_OR_PICKUP',
    );
    const z = await f.radius(2000, { active: false });
    expect(await goLiveBlockers(infra.deps.db, await load())).toContain(
      'NO_DELIVERY_ZONE_OR_PICKUP',
    );
    await f.api('post', `/${z.body.id}/activate`).expect(200);
    expect(await goLiveBlockers(infra.deps.db, await load())).not.toContain(
      'NO_DELIVERY_ZONE_OR_PICKUP',
    );
    // Pickup-only restaurants need no zone.
    const g = await fixture('PickupOnly');
    await infra.deps.db
      .update(restaurants)
      .set({ deliveryEnabled: false })
      .where(eq(restaurants.id, g.restaurant.id));
    const pickupOnly = (
      await infra.deps.db.select().from(restaurants).where(eq(restaurants.id, g.restaurant.id))
    )[0]!;
    expect(await goLiveBlockers(infra.deps.db, pickupOnly)).not.toContain(
      'NO_DELIVERY_ZONE_OR_PICKUP',
    );
  });

  it('moving the restaurant re-centres radius zones and flags polygons', async () => {
    const f = await fixture('Moves');
    const r = await f.radius(1000);
    const p = await f.polygon(square(CENTER, 1500));
    const moved = offset(CENTER, 3000, 0);
    await request(app)
      .patch(`/api/v1/merchant/restaurants/${f.restaurant.id}`)
      .set('Authorization', f.staff.manager)
      .send({ location: moved })
      .expect(200);
    const zones = (await f.api('get')).body.items as {
      id: string;
      needsReview: boolean;
      areaKm2: number;
    }[];
    const radius = zones.find((z) => z.id === r.body.id)!;
    const poly = zones.find((z) => z.id === p.body.id)!;
    expect(radius.needsReview).toBe(false);
    expect(poly.needsReview).toBe(true);
    const near = await matchZone(infra.deps.db, f.restaurant.id, offset(moved, 500, 0));
    expect(near?.id).toBe(r.body.id);
    // Redrawing (or re-saving) the polygon clears the flag.
    const redrawn = await f.api('patch', `/${p.body.id}`).send({ geojson: square(moved, 1500) });
    expect(redrawn.body.needsReview).toBe(false);
    const audit = await infra.deps.db
      .select()
      .from(auditLogs)
      .where(
        and(eq(auditLogs.entityId, f.restaurant.id), eq(auditLogs.action, 'restaurant.updated')),
      );
    expect(audit[0]?.after).toMatchObject({
      zones: { radiusZonesMoved: 1, polygonZonesFlagged: 1 },
    });
  });

  it('audits each change and emits zones.changed', async () => {
    const f = await fixture('Audit');
    const z = await f.radius(2000);
    await f.api('patch', `/${z.body.id}`).send({ deliveryFeeOre: 3900 }).expect(200);
    await f.api('delete', `/${z.body.id}`).expect(204);
    const rows = await infra.deps.db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.entityId, z.body.id), eq(auditLogs.entity, 'delivery_zone')));
    const byAction = Object.fromEntries(rows.map((r) => [r.action, r]));
    expect(Object.keys(byAction).sort()).toEqual(['zone.created', 'zone.deleted', 'zone.updated']);
    expect(byAction['zone.updated']!.before).toEqual({ deliveryFeeOre: 2900 });
    expect(byAction['zone.updated']!.after).toEqual({ deliveryFeeOre: 3900 });
    expect(byAction['zone.created']!.restaurantId).toBe(f.restaurant.id);
    const events = await infra.deps.db
      .select()
      .from(outbox)
      .where(and(eq(outbox.aggregateId, f.restaurant.id), eq(outbox.eventType, 'zones.changed')));
    expect(events).toHaveLength(3);
    expect(events[0]!.payload).toMatchObject({
      restaurantId: f.restaurant.id,
      slug: f.restaurant.slug,
    });
  });
});

describe('delivery zones · access', () => {
  it('cashier toggles but cannot create; kitchen and drivers only read', async () => {
    const f = await fixture('Roles');
    const z = await f.radius(2000);
    const body = { kind: 'radius', name: 'X', radiusM: 1000, deliveryFeeOre: 0 };
    expect((await f.api('post', '', f.staff.cashier).send(body)).status).toBe(403);
    expect(
      (await f.api('patch', `/${z.body.id}`, f.staff.cashier).send({ name: 'Y' })).status,
    ).toBe(403);
    expect((await f.api('delete', `/${z.body.id}`, f.staff.cashier)).status).toBe(403);
    await f.api('post', `/${z.body.id}/deactivate`, f.staff.cashier).expect(200);
    await f.api('post', `/${z.body.id}/activate`, f.staff.cashier).expect(200);
    for (const role of ['kitchen', 'driver'] as const) {
      await f.api('get', '', f.staff[role]).expect(200);
      await f.test(CENTER, f.staff[role]).expect(200);
      expect((await f.api('post', `/${z.body.id}/deactivate`, f.staff[role])).status).toBe(403);
    }
  });

  it("another restaurant's zone id is not found", async () => {
    const a = await fixture('TenantA');
    const b = await fixture('TenantB');
    const zb = await b.radius(2000);
    expect((await a.api('patch', `/${zb.body.id}`).send({ name: 'mine' })).status).toBe(404);
    expect((await a.api('post', `/${zb.body.id}/deactivate`)).status).toBe(404);
    expect((await a.api('delete', `/${zb.body.id}`)).status).toBe(404);
    // B's zones do not show up in A's test-point.
    expect((await a.test(CENTER)).body.covering).toHaveLength(0);
  });
});

describe('delivery zones · customers', () => {
  it('eligibleRestaurants: visible, delivering restaurants with their best zone', async () => {
    const spot = offset(CENTER, 0, -60_000); // Roskilde-ish: nobody else in the suite is there
    const live = await fixture('EligibleLive', { status: 'live', location: spot });
    await live.radius(3000, { name: 'Near', deliveryFeeOre: 1900 });
    await live.radius(6000, { name: 'Far', deliveryFeeOre: 3900 });
    const draft = await fixture('EligibleDraft', { location: spot });
    await draft.radius(3000);
    const noDelivery = await fixture('EligibleNoDelivery', { status: 'live', location: spot });
    await noDelivery.radius(3000);
    await infra.deps.db
      .update(restaurants)
      .set({ deliveryEnabled: false })
      .where(eq(restaurants.id, noDelivery.restaurant.id));

    const found = await eligibleRestaurants(infra.deps.db, offset(spot, 1000, 0));
    const ours = found.filter((z) =>
      [live, draft, noDelivery].some((f) => f.restaurant.id === z.restaurantId),
    );
    expect(ours).toHaveLength(1);
    expect(ours[0]).toMatchObject({
      restaurantId: live.restaurant.id,
      name: 'Near',
      deliveryFeeOre: 1900,
    });
    const farther = await eligibleRestaurants(infra.deps.db, offset(spot, 5000, 0));
    expect(farther.find((z) => z.restaurantId === live.restaurant.id)?.name).toBe('Far');
  });

  it('public quote: fee and minimum, out of area, drafts hidden', async () => {
    const f = await fixture('Quote', { status: 'live' });
    await f.radius(2000, { deliveryFeeOre: 2900, minOrderOre: 10000, extraMinutes: 5 });
    const url = `/api/v1/restaurants/${f.restaurant.slug}/delivery`;
    const inside = offset(CENTER, 1000, 0);
    const ok = await request(app).get(url).query(inside);
    expect(ok.status).toBe(200);
    expect(ok.headers['cache-control']).toBe('public, max-age=60');
    expect(ok.body).toEqual({
      delivers: true,
      deliveryFeeOre: 2900,
      minOrderOre: 10000,
      extraMinutes: 5,
      zoneName: '2000 m',
      reason: null,
    });
    const out = await request(app)
      .get(url)
      .query(offset(CENTER, 5000, 0));
    expect(out.body).toMatchObject({ delivers: false, reason: 'OUT_OF_AREA' });
    expect((await request(app).get(url).query({ lat: 40, lng: 12 })).status).toBe(400);

    const draft = await fixture('QuoteDraft');
    await draft.radius(2000);
    expect(
      (
        await request(app)
          .get(`/api/v1/restaurants/${draft.restaurant.slug}/delivery`)
          .query(inside)
      ).status,
    ).toBe(404);
  });

  it('the public profile shows no delivery status without an active zone', async () => {
    const f = await fixture('Status', { status: 'live' });
    const before = await request(app).get(`/api/v1/restaurants/${f.restaurant.slug}`);
    expect(before.status).toBe(200);
    expect(before.body.status.delivery).toBeNull();
    await f.radius(2000);
    const after = await request(app).get(`/api/v1/restaurants/${f.restaurant.slug}`);
    expect(after.body.status.delivery).not.toBeNull();
  });
});

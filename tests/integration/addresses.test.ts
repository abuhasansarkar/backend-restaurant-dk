import { eq } from 'drizzle-orm';
import type { Express } from 'express';
import request from 'supertest';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AddressProvider } from '../../src/integrations/address/address-provider.js';
import type { FakeAddressProvider } from '../../src/integrations/address/fake-address-provider.js';
import {
  FAKE_ADDRESSES,
  FAKE_POSTCODES,
} from '../../src/integrations/address/fake-address-provider.js';
import { customerAddresses, postcodes } from '../../src/models/addresses.js';
import { customers, users } from '../../src/models/users.js';
import { syncPostcodes } from '../../src/services/address.service.js';
import { createTokenService } from '../../src/services/token.service.js';
import { startTestInfra, testConfig, type TestInfra } from '../helpers/test-app.js';

let infra: TestInfra;
let app: Express;
let provider: FakeAddressProvider;
const tokens = createTokenService(testConfig().auth.accessTokenSecret);

const byText = (text: string) =>
  FAKE_ADDRESSES.find((a) => `${a.street} ${a.houseNo}, ${a.postcode}` === text)!;
const SONDERGADE_AARHUS = byText('Søndergade 1, 8000');
const VEJLE = byText('Søndergade 1, 7100');

beforeAll(async () => {
  infra = await startTestInfra();
  provider = infra.deps.address;
  app = infra.makeApp();
  await syncPostcodes(infra.deps.db, provider);
});

afterAll(async () => {
  await infra?.stop();
});

beforeEach(async () => {
  provider.failing = false;
  const keys = await infra.deps.redis.keys('rl:addresses*');
  if (keys.length) await infra.deps.redis.del(...keys);
});

let seq = 0;
async function signedIn(opts: { customer?: boolean } = {}) {
  const [user] = await infra.deps.db
    .insert(users)
    .values({ email: `addr-${Date.now()}-${seq++}@example.dk` })
    .returning();
  if (opts.customer !== false) await infra.deps.db.insert(customers).values({ userId: user!.id });
  const auth = `Bearer ${await tokens.signAccess({ userId: user!.id, sessionId: uuidv7(), mfa: false })}`;
  return { id: user!.id, auth };
}

describe('lookups', () => {
  it('autocomplete: suggestions, postcode filter, 24 h cache, private caching only', async () => {
    const res = await request(app)
      .get('/api/v1/addresses/autocomplete')
      .query({ q: 'Søndergade 1' });
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('private, max-age=300');
    expect(res.body.items.map((i: { text: string }) => i.text)).toEqual([
      'Søndergade 1, 8000 Aarhus C',
      'Søndergade 1, 7100 Vejle',
    ]);
    expect(res.body.items[0]).toEqual({
      providerId: SONDERGADE_AARHUS.id,
      text: 'Søndergade 1, 8000 Aarhus C',
      postcode: '8000',
      city: 'Aarhus C',
      location: SONDERGADE_AARHUS.location,
    });

    const calls = provider.calls;
    await request(app).get('/api/v1/addresses/autocomplete').query({ q: '  søndergade   1 ' });
    expect(provider.calls).toBe(calls); // same query after normalising → cache hit

    const vejle = await request(app)
      .get('/api/v1/addresses/autocomplete')
      .query({ q: 'Søndergade', postcode: '7100' });
    expect(vejle.body.items.map((i: { postcode: string }) => i.postcode)).toEqual(['7100']);

    expect(
      (await request(app).get('/api/v1/addresses/autocomplete').query({ q: 'Sø' })).status,
    ).toBe(400);
    const sanitizedAway = await request(app)
      .get('/api/v1/addresses/autocomplete')
      .query({ q: '<<>>a' });
    expect(sanitizedAway.body.code).toBe('QUERY_TOO_SHORT');
    expect(
      (
        await request(app)
          .get('/api/v1/addresses/autocomplete')
          .query({ q: 'Søndergade', postcode: '80' })
      ).status,
    ).toBe(400);
  });

  it('a postcode also gives the whole area, a street does not', async () => {
    const area = async (q: string) =>
      (await request(app).get('/api/v1/addresses/autocomplete').query({ q })).body.area;
    const aarhus = {
      text: '8000 Aarhus C',
      postcode: '8000',
      city: 'Aarhus C',
      location: { lat: 56.153, lng: 10.203 },
    };
    expect(await area('8000')).toEqual(aarhus);
    expect(await area('8000 aarhus')).toEqual(aarhus);
    // A postcode without a sample address still has an area.
    expect(await area('1050')).toMatchObject({ text: '1050 København K' });
    for (const q of ['8000 Odense', '9999', 'Søndergade', 'Søndergade 8000']) {
      expect(await area(q), q).toBeNull();
    }
  });

  it('resolve: the full address with coordinates', async () => {
    const res = await request(app).get(`/api/v1/addresses/resolve/${VEJLE.id}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      providerId: VEJLE.id,
      text: 'Søndergade 1, 7100 Vejle',
      street: 'Søndergade',
      houseNo: '1',
      postcode: '7100',
      city: 'Vejle',
      municipalityCode: '630',
      location: VEJLE.location,
    });
    expect((await request(app).get(`/api/v1/addresses/resolve/${uuidv7()}`)).body.code).toBe(
      'ADDRESS_NOT_FOUND',
    );
    expect((await request(app).get('/api/v1/addresses/resolve/not-an-id')).status).toBe(400);
  });

  it('reverse: nearest address within 100 m; outside Denmark is rejected', async () => {
    const near = {
      lat: SONDERGADE_AARHUS.location.lat + 0.0002,
      lng: SONDERGADE_AARHUS.location.lng,
    }; // ~22 m
    const res = await request(app).get('/api/v1/addresses/reverse').query(near);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.body).toMatchObject({
      address: { providerId: SONDERGADE_AARHUS.id, text: 'Søndergade 1, 8000 Aarhus C' },
      confirm: false,
    });
    expect(res.body.distanceMeters).toBeGreaterThan(15);
    expect(res.body.distanceMeters).toBeLessThan(30);

    const imprecise = await request(app)
      .get('/api/v1/addresses/reverse')
      .query({ ...near, accuracy: 250 });
    expect(imprecise.body.confirm).toBe(true);

    // Middle of Jutland, far from any sample address → nothing within 100 m.
    expect(
      (await request(app).get('/api/v1/addresses/reverse').query({ lat: 56.2, lng: 9.2 })).body
        .code,
    ).toBe('ADDRESS_NOT_FOUND');
    expect(
      (await request(app).get('/api/v1/addresses/reverse').query({ lat: 59.91, lng: 10.75 }))
        .status,
    ).toBe(400); // Oslo
    expect(
      (await request(app).get('/api/v1/addresses/reverse').query({ lat: 'x', lng: 10 })).status,
    ).toBe(400);
  });

  it('provider outage → 503, but cached answers keep working', async () => {
    await request(app).get('/api/v1/addresses/autocomplete').query({ q: 'Store Torv' });
    provider.failing = true;
    const fresh = await request(app)
      .get('/api/v1/addresses/autocomplete')
      .query({ q: 'Algade 10' });
    expect(fresh.status).toBe(503);
    expect(fresh.body.code).toBe('ADDRESS_SERVICE_UNAVAILABLE');
    const cachedHit = await request(app)
      .get('/api/v1/addresses/autocomplete')
      .query({ q: 'Store Torv' });
    expect(cachedHit.status).toBe(200);
    expect(cachedHit.body.items.length).toBeGreaterThan(0);
  });

  it('autocomplete is limited to 30 requests per minute per IP', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 31; i++) {
      statuses.push(
        (
          await request(app)
            .get('/api/v1/addresses/autocomplete')
            .query({ q: `Vestergade ${i}` })
        ).status,
      );
    }
    expect(statuses.slice(0, 30).every((s) => s === 200)).toBe(true);
    expect(statuses[30]).toBe(429);
  });
});

describe('postcodes', () => {
  it('lookup', async () => {
    const res = await request(app).get('/api/v1/postcodes/8000');
    expect(res.body).toEqual({
      code: '8000',
      name: 'Aarhus C',
      municipalityCode: '751',
      active: true,
    });
    expect(res.headers['cache-control']).toBe('public, max-age=86400');
    expect((await request(app).get('/api/v1/postcodes/9999')).body.code).toBe('POSTCODE_NOT_FOUND');
    expect((await request(app).get('/api/v1/postcodes/abc')).status).toBe(400);
  });

  it('sync deactivates removed postcodes, unless the list looks truncated', async () => {
    const listing = (list: typeof FAKE_POSTCODES) =>
      ({ listPostcodes: async () => list }) as unknown as AddressProvider;
    const withoutOne = FAKE_POSTCODES.filter((p) => p.code !== '9220');
    expect(await syncPostcodes(infra.deps.db, listing(withoutOne))).toMatchObject({
      deactivated: 1,
    });
    expect((await request(app).get('/api/v1/postcodes/9220')).body.active).toBe(false);
    // A list with a fraction of the postcodes is not trusted for deactivation.
    expect(await syncPostcodes(infra.deps.db, listing(FAKE_POSTCODES.slice(0, 5)))).toMatchObject({
      deactivated: 0,
    });
    await syncPostcodes(infra.deps.db, provider);
    expect((await request(app).get('/api/v1/postcodes/9220')).body.active).toBe(true);
  });
});

describe('saved addresses (/me/addresses)', () => {
  const save = (auth: string, body: object) =>
    request(app).post('/api/v1/me/addresses').set('Authorization', auth).send(body);
  const list = async (auth: string) =>
    (await request(app).get('/api/v1/me/addresses').set('Authorization', auth)).body.items as {
      id: string;
      label: string;
      isDefault: boolean;
    }[];

  it('requires sign-in', async () => {
    expect((await request(app).get('/api/v1/me/addresses')).status).toBe(401);
    expect(
      (await request(app).post('/api/v1/me/addresses').send({ providerId: VEJLE.id })).status,
    ).toBe(401);
  });

  it('home and work: provider address + floor/door/instructions, one default', async () => {
    const me = await signedIn();
    const home = await save(me.auth, {
      providerId: SONDERGADE_AARHUS.id,
      label: 'Hjem',
      floor: '2.',
      door: 'til venstre',
      instructions: 'Ring på hos Jensen',
    });
    expect(home.status).toBe(201);
    expect(home.body).toMatchObject({
      label: 'Hjem',
      text: 'Søndergade 1, 2. tv, 8000 Aarhus C',
      providerId: SONDERGADE_AARHUS.id,
      floor: '2',
      door: 'tv',
      postcode: '8000',
      location: SONDERGADE_AARHUS.location,
      instructions: 'Ring på hos Jensen',
      isDefault: true, // the first address
    });
    const work = await save(me.auth, { providerId: VEJLE.id, label: 'Arbejde', isDefault: true });
    expect(work.body.isDefault).toBe(true);
    expect((await list(me.auth)).map((a) => [a.label, a.isDefault])).toEqual([
      ['Arbejde', true],
      ['Hjem', false],
    ]);

    const patched = await request(app)
      .patch(`/api/v1/me/addresses/${home.body.id}`)
      .set('Authorization', me.auth)
      .send({ floor: 'st', door: '', isDefault: true });
    expect(patched.body).toMatchObject({
      floor: 'st',
      door: null,
      isDefault: true,
      text: 'Søndergade 1, st., 8000 Aarhus C',
    });
    expect((await list(me.auth)).filter((a) => a.isDefault).map((a) => a.label)).toEqual(['Hjem']);
    expect(
      (
        await request(app)
          .patch(`/api/v1/me/addresses/${home.body.id}`)
          .set('Authorization', me.auth)
          .send({ isDefault: false })
      ).status,
    ).toBe(400);
    expect(
      (
        await request(app)
          .patch(`/api/v1/me/addresses/${home.body.id}`)
          .set('Authorization', me.auth)
          .send({})
      ).status,
    ).toBe(400);

    // Deleting the default promotes the oldest remaining address.
    expect(
      (
        await request(app)
          .delete(`/api/v1/me/addresses/${home.body.id}`)
          .set('Authorization', me.auth)
      ).status,
    ).toBe(204);
    expect((await list(me.auth)).map((a) => [a.label, a.isDefault])).toEqual([['Arbejde', true]]);
  });

  it('only provider addresses are accepted', async () => {
    const me = await signedIn();
    expect((await save(me.auth, { providerId: 'Søndergade 1, 8000 Aarhus C' })).status).toBe(400);
    const unknown = await save(me.auth, { providerId: uuidv7() });
    expect(unknown.status).toBe(422);
    expect(unknown.body.code).toBe('ADDRESS_NOT_FOUND');
    expect((await save(me.auth, { providerId: VEJLE.id, floor: 'tag' })).status).toBe(400);
    expect(
      (await save(me.auth, { providerId: VEJLE.id, instructions: 'x'.repeat(301) })).status,
    ).toBe(400);
  });

  it('another user cannot see or change my addresses', async () => {
    const me = await signedIn();
    const other = await signedIn();
    const mine = (await save(me.auth, { providerId: VEJLE.id })).body;
    expect(await list(other.auth)).toEqual([]);
    expect(
      (
        await request(app)
          .patch(`/api/v1/me/addresses/${mine.id}`)
          .set('Authorization', other.auth)
          .send({ label: 'x' })
      ).status,
    ).toBe(404);
    expect(
      (
        await request(app)
          .delete(`/api/v1/me/addresses/${mine.id}`)
          .set('Authorization', other.auth)
      ).status,
    ).toBe(404);
  });

  it('at most 10, also under concurrent saves, with exactly one default', async () => {
    const me = await signedIn();
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        save(me.auth, { providerId: FAKE_ADDRESSES[i]!.id, isDefault: true }),
      ),
    );
    expect(results.filter((r) => r.status === 201)).toHaveLength(10);
    expect(results.filter((r) => r.status === 409).map((r) => r.body.code)).toEqual([
      'LIMIT_REACHED',
      'LIMIT_REACHED',
    ]);
    const saved = await list(me.auth);
    expect(saved).toHaveLength(10);
    expect(saved.filter((a) => a.isDefault)).toHaveLength(1);
  });

  it('staff accounts without a customer row can save; addresses go with the account', async () => {
    const staff = await signedIn({ customer: false });
    expect((await save(staff.auth, { providerId: VEJLE.id })).status).toBe(201);
    await infra.deps.db.delete(users).where(eq(users.id, staff.id));
    const left = await infra.deps.db
      .select()
      .from(customerAddresses)
      .where(eq(customerAddresses.customerId, staff.id));
    expect(left).toEqual([]);
  });

  it('a postcode missing from the table is added from the provider address', async () => {
    await infra.deps.db.delete(postcodes).where(eq(postcodes.code, '3700'));
    const me = await signedIn();
    const ronne = byText('Store Torv 5, 3700');
    expect((await save(me.auth, { providerId: ronne.id })).status).toBe(201);
    expect((await request(app).get('/api/v1/postcodes/3700')).body).toMatchObject({
      name: 'Rønne',
      active: true,
    });
  });
});

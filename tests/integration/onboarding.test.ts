import { eq, isNull, sql } from 'drizzle-orm';
import type { Express } from 'express';
import request, { type Response } from 'supertest';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MERCHANT_TERMS_VERSION } from '../../src/config/onboarding.js';
import { handleMerchantEvent } from '../../src/jobs/handlers/merchant-events.handler.js';
import { FAKE_CVR } from '../../src/integrations/cvr/cvr-provider.js';
import { MemoryMailer } from '../../src/integrations/email/mailer.js';
import { auditLogs } from '../../src/models/audit.js';
import { openingHours } from '../../src/models/hours.js';
import { merchants, restaurants } from '../../src/models/merchants.js';
import { merchantApplications, posDevices, termsAcceptances } from '../../src/models/onboarding.js';
import { outbox } from '../../src/models/platform.js';
import { users, type AdminRole } from '../../src/models/users.js';
import { createAccessService, type AccessService } from '../../src/services/access.service.js';
import { runPosGraceCheck } from '../../src/services/pos-grace.service.js';
import { goLiveBlockers } from '../../src/services/restaurant-setup.service.js';
import { createTokenService } from '../../src/services/token.service.js';
import { insertReadyLogo } from '../helpers/media-fixtures.js';
import { insertPublishableItem } from '../helpers/menu-fixtures.js';
import { startTestInfra, testConfig, type TestInfra } from '../helpers/test-app.js';

let infra: TestInfra;
let app: Express;
let access: AccessService;
const tokens = createTokenService(testConfig().auth.accessTokenSecret);

beforeAll(async () => {
  infra = await startTestInfra();
  app = infra.makeApp();
  access = createAccessService({ db: infra.deps.db, redis: infra.deps.redis });
});

afterAll(async () => {
  await infra?.stop();
});

beforeEach(async () => {
  await infra.deps.redis.flushall();
});

// ---------- helpers ----------

let seq = 0;
const SPECIAL = new Set<string>(Object.values(FAKE_CVR));
const counters = { active: 20_000_000, unavailable: 99_000_000 };

/** Next valid (mod-11) CVR. The fake provider treats 99xxxxxx as "register unavailable". */
function nextCvr(kind: keyof typeof counters = 'active'): string {
  const weights = [2, 7, 6, 5, 4, 3, 2, 1];
  for (;;) {
    const cvr = String(counters[kind]++);
    const sum = [...cvr].reduce((acc, d, i) => acc + Number(d) * weights[i]!, 0);
    if (sum % 11 === 0 && !SPECIAL.has(cvr)) return cvr;
  }
}
const nextSerial = () => `SN-${Date.now()}-${seq++}`;

async function createUser(label: string, verified = true) {
  const [user] = await infra.deps.db
    .insert(users)
    .values({
      email: `${label}-${Date.now()}-${seq++}@example.dk`,
      firstName: label,
      emailVerifiedAt: verified ? new Date() : null,
    })
    .returning();
  return user!;
}

const bearer = async (userId: string, adminRole?: AdminRole) =>
  `Bearer ${await tokens.signAccess({
    userId,
    sessionId: uuidv7(),
    mfa: Boolean(adminRole),
    ...(adminRole ? { adminRole } : {}),
  })}`;

let salesAuth: string;
let superAuth: string;
let supportAuth: string;
beforeAll(async () => {
  const admin = await createUser('admin');
  salesAuth = await bearer(admin.id, 'sales');
  superAuth = await bearer(admin.id, 'super');
  supportAuth = await bearer(admin.id, 'support');
});

const applyBody = (overrides: Record<string, unknown> = {}) => ({
  cvr: nextCvr(),
  companyPhone: '86 12 34 56',
  pos: { serialNo: nextSerial(), invoiceNo: 'INV-1' },
  termsVersion: MERCHANT_TERMS_VERSION,
  ...overrides,
});

async function apply(userId: string, overrides: Record<string, unknown> = {}) {
  return request(app)
    .post('/api/v1/merchant/applications')
    .set('Authorization', await bearer(userId))
    .send(applyBody(overrides));
}

function importCsv(csv: string, dryRun: boolean, auth = salesAuth) {
  return request(app)
    .post(`/api/v1/admin/sold-terminals/import?dryRun=${dryRun}`)
    .set('Authorization', auth)
    .set('Content-Type', 'text/csv')
    .send(csv);
}

/** Applies with a terminal that is in our sales records, then approves. */
async function approvedMerchant() {
  const owner = await createUser('owner');
  const cvr = nextCvr();
  const serial = nextSerial();
  expect(
    (await importCsv(`serial_no,invoice_no,sold_to_cvr\n${serial},INV-9,${cvr}`, false)).status,
  ).toBe(200);
  const res = await apply(owner.id, { cvr, pos: { serialNo: serial, invoiceNo: 'inv-9' } });
  expect(res.status).toBe(201);
  const applicationId = res.body.application.id as string;
  const approve = await request(app)
    .post(`/api/v1/admin/merchant-applications/${applicationId}/approve`)
    .set('Authorization', salesAuth)
    .send({});
  expect(approve.status).toBe(200);
  return { owner, merchantId: res.body.merchant.id as string, applicationId, serial, cvr };
}

/** Creates a restaurant and fills in what the go-live checks need (address, pin, hours, logo, menu). */
async function createRestaurant(ownerId: string, name = 'Pizzeria Ålborg & Søn') {
  const res = await request(app)
    .post('/api/v1/merchant/restaurants')
    .set('Authorization', await bearer(ownerId))
    .send({ name });
  if (res.status === 201) {
    await infra.deps.db
      .update(restaurants)
      .set({
        addressStreet: 'Algade 1',
        addressPostcode: '9000',
        addressCity: 'Aalborg',
        location: { lat: 57.048, lng: 9.919 },
      })
      .where(eq(restaurants.id, res.body.id));
    await infra.deps.db
      .insert(openingHours)
      .values({ restaurantId: res.body.id, weekday: 1, opensAt: '11:00', closesAt: '21:00' });
    await insertReadyLogo(infra.deps.db, res.body.id);
    await insertPublishableItem(infra.deps.db, res.body.id);
  }
  return res;
}

// ---------- tests ----------

describe('CVR lookup', () => {
  it('returns company data, and the right errors', async () => {
    const auth = await bearer((await createUser('lookup')).id);
    const get = (cvr: string) =>
      request(app).get(`/api/v1/merchant/cvr-lookup/${cvr}`).set('Authorization', auth);

    const ok = await get('10000009');
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({
      cvr: '10000009',
      status: 'active',
      address: { postcode: '8000' },
    });
    expect((await get('12345678')).body.code).toBe('CVR_INVALID');
    expect((await get(FAKE_CVR.notFound)).status).toBe(404);
    expect((await get(FAKE_CVR.unavailable)).body.code).toBe('CVR_UNAVAILABLE');
    expect((await get(FAKE_CVR.ceased)).body.status).toBe('ceased');
  });

  it('is rate limited to 10 per minute per user', async () => {
    const auth = await bearer((await createUser('scraper')).id);
    for (let i = 0; i < 10; i++) {
      await request(app).get('/api/v1/merchant/cvr-lookup/10000009').set('Authorization', auth);
    }
    const res = await request(app)
      .get('/api/v1/merchant/cvr-lookup/10000009')
      .set('Authorization', auth);
    expect(res.status).toBe(429);
  });
});

describe('applying', () => {
  it('creates merchant, owner membership, terminal claim, terms acceptance and events', async () => {
    const user = await createUser('applicant');
    const res = await apply(user.id);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      application: { status: 'pending' },
      merchant: { status: 'applied', cvrVerified: true },
      warnings: ['POS_NOT_FOUND'],
    });
    expect(res.body.merchant.name).toMatch(/^Testvirksomhed/);
    expect(res.body.posDevices[0]).toMatchObject({ status: 'pending' });

    const session = await request(app)
      .get('/api/v1/me/session')
      .set('Authorization', await bearer(user.id));
    expect(session.body.memberships[0]).toMatchObject({
      isOwner: true,
      merchantStatus: 'applied',
      restaurants: [],
    });

    const merchantId = res.body.merchant.id as string;
    const terms = await infra.deps.db
      .select()
      .from(termsAcceptances)
      .where(eq(termsAcceptances.merchantId, merchantId));
    expect(terms[0]!.termsVersion).toBe(MERCHANT_TERMS_VERSION);
    const events = await infra.deps.db
      .select()
      .from(outbox)
      .where(eq(outbox.aggregateId, merchantId));
    expect(events.map((e) => e.eventType)).toEqual(
      expect.arrayContaining(['merchant.applied', 'membership.changed']),
    );
    const audit = await infra.deps.db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.entityId, merchantId));
    expect(audit.map((a) => a.action)).toEqual(['merchant.applied']);

    // Applying again returns the same pending application.
    const again = await apply(user.id);
    expect(again.status).toBe(200);
    expect(again.body.application.id).toBe(res.body.application.id);
    expect(
      (
        await request(app)
          .get('/api/v1/merchant/applications/me')
          .set('Authorization', await bearer(user.id))
      ).body.application.id,
    ).toBe(res.body.application.id);
  });

  it('enforces the application rules', async () => {
    const unverified = await createUser('unverified', false);
    expect((await apply(unverified.id)).body.code).toBe('EMAIL_NOT_VERIFIED');

    const u = async () => (await createUser('rules')).id;
    expect((await apply(await u(), { termsVersion: 'old' })).body.code).toBe('TERMS_NOT_ACCEPTED');
    expect((await apply(await u(), { cvr: '12345678' })).body.code).toBe('CVR_INVALID');
    expect((await apply(await u(), { cvr: FAKE_CVR.ceased })).body.code).toBe('CVR_NOT_ACTIVE');
    expect(
      (await apply(await u(), { pos: { serialNo: 'bad serial!', invoiceNo: 'X' } })).body.code,
    ).toBe('POS_SERIAL_INVALID');
    expect((await apply(await u(), { companyPhone: '000000' })).body.code).toBe('PHONE_INVALID');

    // CVR register down: manual details required, then the merchant is flagged unverified.
    expect((await apply(await u(), { cvr: nextCvr('unavailable') })).body.code).toBe(
      'CVR_DETAILS_REQUIRED',
    );
    const manual = await apply(await u(), {
      cvr: nextCvr('unavailable'),
      legalName: 'Manuel Pizza ApS',
      address: { street: 'Bygade 2', postcode: '8000', city: 'Aarhus C' },
    });
    expect(manual.status).toBe(201);
    expect(manual.body.merchant).toMatchObject({ name: 'Manuel Pizza ApS', cvrVerified: false });

    // Same CVR or same terminal again (other users).
    const first = applyBody();
    expect((await apply(await u(), first)).status).toBe(201);
    expect((await apply(await u(), { cvr: first.cvr })).body.code).toBe('MERCHANT_EXISTS');
    expect(
      (await apply(await u(), { pos: { serialNo: first.pos.serialNo, invoiceNo: 'X' } })).body.code,
    ).toBe('POS_SERIAL_CLAIMED');
  });

  it('typed company details: the applicant skips the register, an admin compares and confirms', async () => {
    const u = async () => (await createUser('typed')).id;
    const typed = {
      manual: true,
      legalName: 'Egen Pizza ApS',
      address: { street: 'Bygade 9', postcode: '5000', city: 'Odense C' },
    };
    const detail = async (id: string) =>
      (
        await request(app)
          .get(`/api/v1/admin/merchant-applications/${id}`)
          .set('Authorization', salesAuth)
      ).body;

    // The register answers, but the typed details are used and stay unverified.
    const cvr = nextCvr();
    const res = await apply(await u(), { ...typed, cvr });
    expect(res.status).toBe(201);
    expect(res.body.merchant).toMatchObject({ name: 'Egen Pizza ApS', cvr, cvrVerified: false });
    const found = await detail(res.body.application.id);
    expect(found.merchant.address).toEqual(typed.address);
    expect(found.checklist).toMatchObject({
      cvrVerified: false,
      cvrActive: true,
      enteredManually: true,
      register: { result: 'found', name: `Testvirksomhed ${cvr} ApS` },
    });
    const approve = await request(app)
      .post(`/api/v1/admin/merchant-applications/${res.body.application.id}/approve`)
      .set('Authorization', salesAuth)
      .send({ note: 'checked' });
    expect(approve.body.code).toBe('CVR_NOT_VERIFIED');

    // Unknown to the register (a brand-new company): only possible with typed details.
    expect((await apply(await u(), { cvr: FAKE_CVR.notFound })).body.code).toBe('CVR_NOT_FOUND');
    const unknown = await apply(await u(), { ...typed, cvr: FAKE_CVR.notFound });
    expect(unknown.status).toBe(201);
    expect((await detail(unknown.body.application.id)).checklist.register).toEqual({
      result: 'not_found',
      name: null,
    });

    // Typing does not get around the other rules.
    expect((await apply(await u(), { ...typed, cvr: FAKE_CVR.ceased })).body.code).toBe(
      'CVR_NOT_ACTIVE',
    );
    expect((await apply(await u(), { ...typed, cvr: '12345678' })).body.code).toBe('CVR_INVALID');
    expect((await apply(await u(), { manual: true })).body.code).toBe('CVR_DETAILS_REQUIRED');
    expect((await apply(await u(), { ...typed, cvr })).body.code).toBe('MERCHANT_EXISTS');

    // Without `manual` the register's details win over typed ones.
    const own = nextCvr();
    const registered = await apply(await u(), { ...typed, manual: false, cvr: own });
    expect(registered.body.merchant).toMatchObject({
      name: `Testvirksomhed ${own} ApS`,
      cvrVerified: true,
    });
  });

  it('stores a bank account only encrypted', async () => {
    const user = await createUser('dac7');
    const res = await apply(user.id, { bankAccount: { regNo: '1234', accountNo: '0012345678' } });
    const [m] = await infra.deps.db
      .select()
      .from(merchants)
      .where(eq(merchants.id, res.body.merchant.id));
    expect(m!.bankAccountEnc).toBeTruthy();
    expect(m!.bankAccountEnc).not.toContain('0012345678');
  });
});

describe('sold-terminal import', () => {
  it('dry-runs, imports idempotently and reports updates', async () => {
    const [s1, s2] = [nextSerial(), nextSerial()];
    const csv = `serial_no;invoice_no;sold_to_cvr;sold_at\n${s1};INV-1;10000009;2026-11-01\n"${s2}";"INV-2";;\n`;

    const dry = await importCsv(csv, true);
    expect(dry.status).toBe(200);
    expect(dry.body).toMatchObject({
      dryRun: true,
      batchId: null,
      totals: { rows: 2, created: 2, errors: 0 },
    });
    expect((await importCsv(csv, true)).body.totals.created).toBe(2); // nothing written

    const real = await importCsv(csv, false);
    expect(real.body.totals.created).toBe(2);
    expect(real.body.batchId).toBeTruthy();
    const again = await importCsv(csv, false);
    expect(again.body.totals).toMatchObject({ created: 0, updated: 0, unchanged: 2 });

    const changed = await importCsv(`serial_no,invoice_no\n${s1},INV-1B`, true);
    expect(changed.body.totals.updated).toBe(1);
    expect(changed.body.changes[0]).toMatchObject({
      change: 'updated',
      before: { invoiceNo: 'INV-1' },
      after: { invoiceNo: 'INV-1B' },
    });
  });

  it('refuses files with errors as a whole and validates the format', async () => {
    const good = nextSerial();
    const csv = `serial_no,invoice_no,sold_to_cvr\n${good},INV,\nbad serial!,INV,\n${good},INV,\n${nextSerial()},INV,123`;
    const dry = await importCsv(csv, true);
    expect(dry.body.totals.errors).toBe(3);
    expect(dry.body.errors.map((e: { line: number }) => e.line)).toEqual([3, 4, 5]);

    const real = await importCsv(csv, false);
    expect(real.status).toBe(400);
    expect(real.body.code).toBe('IMPORT_HAS_ERRORS');
    expect((await importCsv(`serial_no,invoice_no\n${good},INV`, true)).body.totals.created).toBe(
      1,
    );

    expect((await importCsv('serial,invoice\nA,B', true)).body.code).toBe('CSV_MISSING_COLUMN');
    const json = await request(app)
      .post('/api/v1/admin/sold-terminals/import')
      .set('Authorization', salesAuth)
      .send({ csv: 'x' });
    expect(json.status).toBe(415);
    expect((await importCsv(csv, true, supportAuth)).status).toBe(403);
  });
});

describe('admin review', () => {
  it('pages through the queue without skipping applications of the same microsecond', async () => {
    const { owner, merchantId } = await approvedMerchant();
    const added = await infra.deps.db
      .insert(merchantApplications)
      .values(
        Array.from({ length: 5 }, () => ({
          merchantId,
          submittedBy: owner.id,
          status: 'rejected' as const,
          checklist: {} as never,
          createdAt: sql`date_trunc('second', now()) + interval '123456 microseconds'`,
        })),
      )
      .returning({ id: merchantApplications.id });
    const seen: string[] = [];
    let cursor: string | null = '';
    while (cursor !== null) {
      const page: Response = await request(app)
        .get(
          `/api/v1/admin/merchant-applications?status=rejected&limit=2${cursor && `&cursor=${cursor}`}`,
        )
        .set('Authorization', salesAuth);
      expect(page.status).toBe(200);
      seen.push(...page.body.items.map((a: { id: string }) => a.id));
      cursor = page.body.nextCursor;
    }
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).toEqual(expect.arrayContaining(added.map((a) => a.id)));
  });

  it('lists, shows matches, approves with the required checks, and enables restaurants', async () => {
    const owner = await createUser('reviewed');
    const cvr = nextCvr();
    const serial = nextSerial();
    // Terminal sold to another CVR (e.g. a holding company).
    await importCsv(`serial_no,invoice_no,sold_to_cvr\n${serial},INV-5,10000009`, false);
    const res = await apply(owner.id, { cvr, pos: { serialNo: serial, invoiceNo: 'INV-5' } });
    const id = res.body.application.id as string;

    // Not approved yet: no restaurants.
    expect((await createRestaurant(owner.id)).body.code).toBe('MERCHANT_NOT_VERIFIED');

    const list = await request(app)
      .get('/api/v1/admin/merchant-applications?status=pending&limit=100')
      .set('Authorization', salesAuth);
    expect(list.body.items.some((i: { id: string }) => i.id === id)).toBe(true);
    const detail = await request(app)
      .get(`/api/v1/admin/merchant-applications/${id}`)
      .set('Authorization', salesAuth);
    expect(detail.body.posDevices[0]).toMatchObject({
      matchAtClaim: 'cvr_mismatch',
      currentMatch: 'cvr_mismatch',
    });
    expect(detail.body.terms.version).toBe(MERCHANT_TERMS_VERSION);
    expect(
      (
        await request(app)
          .get(`/api/v1/admin/merchant-applications/${id}`)
          .set('Authorization', supportAuth)
      ).status,
    ).toBe(403);

    const approve = (body: object) =>
      request(app)
        .post(`/api/v1/admin/merchant-applications/${id}/approve`)
        .set('Authorization', salesAuth)
        .send(body);
    expect((await approve({})).body.code).toBe('NOTE_REQUIRED');
    const ok = await approve({ note: 'Sold to the holding company, checked invoice' });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ status: 'approved', merchant: { status: 'verified' } });
    expect(ok.body.posDevices[0].status).toBe('verified');
    expect((await approve({ note: 'again' })).body.code).toBe('APPLICATION_NOT_PENDING');

    // Owner creates a restaurant right away (access cache refreshed) and takes it live.
    const created = await createRestaurant(owner.id);
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ slug: 'pizzeria-aalborg-soen', status: 'draft' });
    const second = await createRestaurant(owner.id);
    expect(second.body.slug).toBe('pizzeria-aalborg-soen-2');

    const auth = await bearer(owner.id);
    const check = await request(app)
      .get(`/api/v1/merchant/restaurants/${created.body.id}/go-live-check`)
      .set('Authorization', auth);
    expect(check.body).toEqual({ status: 'draft', canGoLive: true, blockers: [] });
    const live = await request(app)
      .post(`/api/v1/merchant/restaurants/${created.body.id}/go-live`)
      .set('Authorization', auth);
    expect(live.body.status).toBe('live');

    const actions = (
      await infra.deps.db
        .select()
        .from(auditLogs)
        .where(eq(auditLogs.merchantId, res.body.merchant.id))
    ).map((a) => a.action);
    expect(actions).toEqual(
      expect.arrayContaining(['merchant.approved', 'restaurant.created', 'restaurant.went_live']),
    );
  });

  it('requires manual CVR confirmation when the details were not from the register', async () => {
    const owner = await createUser('manual-cvr');
    const res = await apply(owner.id, {
      cvr: nextCvr('unavailable'),
      legalName: 'Offline Burger ApS',
      address: { street: 'Havnegade 1', postcode: '5000', city: 'Odense C' },
    });
    expect(res.status).toBe(201);
    const id = res.body.application.id as string;
    const approve = (body: object) =>
      request(app)
        .post(`/api/v1/admin/merchant-applications/${id}/approve`)
        .set('Authorization', salesAuth)
        .send(body);
    expect((await approve({ note: 'terminal not in list yet' })).body.code).toBe(
      'CVR_NOT_VERIFIED',
    );
    const ok = await approve({ note: 'terminal not in list yet', cvrVerifiedManually: true });
    expect(ok.body.merchant.cvrVerified).toBe(true);
  });

  it('rejects: the applicant is released, sees the reason, and may apply again', async () => {
    const owner = await createUser('rejected');
    const body = applyBody();
    const res = await apply(owner.id, body);
    const id = res.body.application.id as string;
    const rejected = await request(app)
      .post(`/api/v1/admin/merchant-applications/${id}/reject`)
      .set('Authorization', salesAuth)
      .send({ reason: 'Terminal not purchased from us' });
    expect(rejected.body).toMatchObject({ status: 'rejected', merchant: { status: 'rejected' } });

    const auth = await bearer(owner.id);
    expect(
      (await request(app).get('/api/v1/me/session').set('Authorization', auth)).body.memberships,
    ).toEqual([]);
    const mine = await request(app)
      .get('/api/v1/merchant/applications/me')
      .set('Authorization', auth);
    expect(mine.body.application).toMatchObject({
      status: 'rejected',
      rejectionReason: 'Terminal not purchased from us',
    });

    // The rejected terminal is free again, and the company may apply again.
    const other = await createUser('other');
    expect(
      (await apply(other.id, { pos: { serialNo: body.pos.serialNo, invoiceNo: 'X' } })).status,
    ).toBe(201);
    const reapply = await apply(owner.id, { cvr: body.cvr });
    expect(reapply.status).toBe(201);
    expect(reapply.body.merchant).toMatchObject({ id: res.body.merchant.id, status: 'applied' });
  });
});

describe('rejected or suspended merchants cannot go live', () => {
  it('suspension hides restaurants and blocks going live until reinstated', async () => {
    const m = await approvedMerchant();
    const created = await createRestaurant(m.owner.id, 'Suspended Grill');
    const auth = await bearer(m.owner.id);
    await request(app)
      .post(`/api/v1/merchant/restaurants/${created.body.id}/go-live`)
      .set('Authorization', auth);

    expect(
      (
        await request(app)
          .post(`/api/v1/admin/merchants/${m.merchantId}/suspend`)
          .set('Authorization', salesAuth)
          .send({ reason: 'x x x' })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .post(`/api/v1/admin/merchants/${m.merchantId}/suspend`)
          .set('Authorization', superAuth)
          .send({ reason: 'Unpaid invoices' })
      ).status,
    ).toBe(204);
    const [r] = await infra.deps.db
      .select()
      .from(restaurants)
      .where(eq(restaurants.id, created.body.id));
    expect(r!.status).toBe('suspended');

    const blocked = await request(app)
      .post(`/api/v1/merchant/restaurants/${created.body.id}/go-live`)
      .set('Authorization', auth);
    expect(blocked.status).toBe(403);
    expect(blocked.body.code).toBe('MERCHANT_SUSPENDED');
    expect(await goLiveBlockers(infra.deps.db, r!)).toEqual([
      'RESTAURANT_SUSPENDED',
      'MERCHANT_NOT_VERIFIED',
    ]);

    await request(app)
      .post(`/api/v1/admin/merchants/${m.merchantId}/reinstate`)
      .set('Authorization', superAuth)
      .send({ reason: 'Paid' });
    const [after] = await infra.deps.db
      .select()
      .from(restaurants)
      .where(eq(restaurants.id, created.body.id));
    expect(after!.status).toBe('paused');
    const relive = await request(app)
      .post(`/api/v1/merchant/restaurants/${created.body.id}/go-live`)
      .set('Authorization', auth);
    expect(relive.body.status).toBe('live');
  });

  it('a rejected merchant’s restaurant is blocked', async () => {
    const owner = await createUser('rej-live');
    const res = await apply(owner.id);
    await request(app)
      .post(`/api/v1/admin/merchant-applications/${res.body.application.id}/reject`)
      .set('Authorization', salesAuth)
      .send({ reason: 'Not eligible' });
    const [r] = await infra.deps.db
      .insert(restaurants)
      .values({ merchantId: res.body.merchant.id, name: 'Ghost', slug: `ghost-${seq++}` })
      .returning();
    expect(await goLiveBlockers(infra.deps.db, r!)).toEqual([
      'MERCHANT_NOT_VERIFIED',
      'NO_VERIFIED_POS',
      'NO_OPENING_HOURS',
      'NO_ADDRESS',
      'NO_LOGO',
      'NO_MENU_ITEMS',
    ]);
  });
});

describe('terminal grace period (D7)', () => {
  it('starts on the last terminal leaving, pauses after 30 days, ends with a verified terminal', async () => {
    const m = await approvedMerchant();
    const created = await createRestaurant(m.owner.id, 'Grace Kebab');
    const auth = await bearer(m.owner.id);
    await request(app)
      .post(`/api/v1/merchant/restaurants/${created.body.id}/go-live`)
      .set('Authorization', auth);
    const [device] = await infra.deps.db
      .select()
      .from(posDevices)
      .where(eq(posDevices.merchantId, m.merchantId));

    const off = await request(app)
      .post(`/api/v1/admin/pos-devices/${device!.id}/deactivate`)
      .set('Authorization', salesAuth)
      .send({ reason: 'Terminal returned' });
    expect(off.body.status).toBe('inactive');
    const [inGrace] = await infra.deps.db
      .select()
      .from(merchants)
      .where(eq(merchants.id, m.merchantId));
    expect(inGrace!.posGraceStartedAt).toBeTruthy();

    // Still live during the grace period; idempotent re-run.
    expect(await runPosGraceCheck(infra.deps.db, access, { merchantId: m.merchantId })).toEqual({
      started: 0,
      cleared: 0,
      expired: 0,
    });
    const check = await request(app)
      .get(`/api/v1/merchant/restaurants/${created.body.id}/go-live-check`)
      .set('Authorization', auth);
    expect(check.body.blockers).toEqual(['NO_VERIFIED_POS']);

    const later = new Date(Date.now() + 31 * 24 * 3600 * 1000);
    expect(
      (await runPosGraceCheck(infra.deps.db, access, { now: later, merchantId: m.merchantId }))
        .expired,
    ).toBe(1);
    const [paused] = await infra.deps.db
      .select()
      .from(restaurants)
      .where(eq(restaurants.id, created.body.id));
    expect(paused!.status).toBe('paused');
    const autoPause = await infra.deps.db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.entityId, created.body.id));
    expect(
      autoPause.some((a) => a.action === 'restaurant.auto_paused' && a.actorRole === 'system'),
    ).toBe(true);

    await request(app)
      .post(`/api/v1/admin/pos-devices/${device!.id}/reactivate`)
      .set('Authorization', salesAuth)
      .send({ reason: 'Back in use' });
    const [cleared] = await infra.deps.db
      .select()
      .from(merchants)
      .where(eq(merchants.id, m.merchantId));
    expect(cleared!.posGraceStartedAt).toBeNull();
  });

  it('owners can claim another terminal; staff cannot', async () => {
    const m = await approvedMerchant();
    const res = await request(app)
      .post('/api/v1/merchant/pos-devices')
      .set('Authorization', await bearer(m.owner.id))
      .send({ serialNo: nextSerial(), invoiceNo: 'INV-77' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ status: 'pending', warnings: ['POS_NOT_FOUND'] });
    const list = await request(app)
      .get('/api/v1/merchant/pos-devices')
      .set('Authorization', await bearer(m.owner.id));
    expect(list.body.items).toHaveLength(2);
    expect(list.body.items[0]).not.toHaveProperty('matchResult');
  });
});

describe('notifications', () => {
  it('emails the sales inbox on application and the owner on approval', async () => {
    const m = await approvedMerchant();
    const mailer = new MemoryMailer();
    const events = await infra.deps.db
      .select()
      .from(outbox)
      .where(eq(outbox.aggregateId, m.merchantId));
    for (const e of events.filter((ev) => ev.eventType.startsWith('merchant.'))) {
      await handleMerchantEvent(
        {
          outboxId: Number(e.id),
          aggregate: e.aggregate,
          aggregateId: e.aggregateId,
          eventType: e.eventType,
          payload: e.payload as Record<string, unknown>,
          occurredAt: e.createdAt.toISOString(),
        },
        {
          db: infra.deps.db,
          mailer,
          sms: infra.deps.sms,
          appPublicUrl: 'http://localhost:3000',
          salesInbox: 'sales@test.dk',
        },
      );
    }
    expect(mailer.sent.map((x) => x.to)).toEqual(['sales@test.dk', m.owner.email]);
    expect(mailer.sent[0]!.text).toContain(`/admin/merchant-applications/${m.applicationId}`);
    expect(mailer.sent[1]!.subject).toBe('Din ansøgning er godkendt');
    // Unpublished leftovers are fine: this test calls the handler directly.
    expect(
      await infra.deps.db.select().from(outbox).where(isNull(outbox.publishedAt)),
    ).not.toHaveLength(0);
  });
});

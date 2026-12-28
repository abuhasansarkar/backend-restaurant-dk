import { and, eq, inArray } from 'drizzle-orm';
import type { Express } from 'express';
import request from 'supertest';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  DAC7_CONSIDERATION_SETTING,
  DAC7_EXCLUSIONS_SETTING,
  DAC7_PERIOD_SETTING,
} from '../../src/config/dac7.js';
import { auditLogs } from '../../src/models/audit.js';
import { paymentTransactions, refunds } from '../../src/models/delivery.js';
import { membershipRestaurantRoles, merchants, restaurants } from '../../src/models/merchants.js';
import { payments, restaurantOrders } from '../../src/models/orders.js';
import { appSettings } from '../../src/models/platform.js';
import { adminUsers, type AdminRole } from '../../src/models/users.js';
import { createAccessService } from '../../src/services/access.service.js';
import { SYSTEM_ACTOR } from '../../src/services/audit.service.js';
import { createDac7Service, type Dac7Seller } from '../../src/services/dac7.service.js';
import {
  createMembershipService,
  type MembershipService,
} from '../../src/services/membership.service.js';
import { clearSettingsCache } from '../../src/services/settings.service.js';
import { createTokenService } from '../../src/services/token.service.js';
import { encrypt } from '../../src/utils/crypto.js';
import { parseCsv } from '../../src/utils/csv.js';
import { copenhagenToUtc, toCopenhagenParts } from '../../src/utils/time.js';
import { generateTotpSecret, timeStep, totpCode } from '../../src/utils/totp.js';
import { DAC7_COLUMNS } from '../../src/views/dac7.view.js';
import { createOrderFixtures } from '../helpers/order-fixtures.js';
import {
  startTestInfra,
  TEST_ENCRYPTION_KEY,
  testConfig,
  type TestInfra,
} from '../helpers/test-app.js';

let infra: TestInfra;
let app: Express;
let memberships: MembershipService;
const tokens = createTokenService(testConfig().auth.accessTokenSecret);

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
const db = () => infra.deps.db;

const CURRENT = Number(toCopenhagenParts(new Date()).date.slice(0, 4));
const Y = CURRENT - 1;
/** A Copenhagen wall-clock time as an instant. */
const local = (date: string, hm: string) => {
  const [h, m] = hm.split(':').map(Number) as [number, number];
  return copenhagenToUtc(date, h * 60 + m);
};

/** An admin with a real TOTP secret and a signed-in (MFA) bearer. */
async function admin(role: AdminRole) {
  const u = await fx.user(`dac7-${role}`);
  const secret = generateTotpSecret();
  await db()
    .insert(adminUsers)
    .values({ userId: u.id, role, totpSecretEnc: encrypt(TEST_ENCRYPTION_KEY, secret) });
  const bearer = `Bearer ${await tokens.signAccess({
    userId: u.id,
    sessionId: uuidv7(),
    mfa: true,
    adminRole: role,
  })}`;
  /** Each call gets a fresh code: forget the last accepted step first (codes are single-use). */
  const exportCsv = async (query: string, code: string | null = 'fresh') => {
    await db().update(adminUsers).set({ totpLastStep: null }).where(eq(adminUsers.userId, u.id));
    const r = request(app)
      .get(`/api/v1/admin/exports/dac7?${query}`)
      .set('Authorization', bearer)
      .buffer(true)
      .parse((res, cb) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => (data += chunk));
        res.on('end', () => cb(null, data));
      });
    if (code === 'fresh') r.set('x-totp-code', totpCode(secret, timeStep()));
    else if (code !== null) r.set('x-totp-code', code);
    return r;
  };
  return { ...u, secret, bearer, exportCsv };
}

type Pay = 'cash' | 'terminal' | 'online' | { mixedTerminalOre: number };

/** Places a pickup order, then rewrites it as completed at `completedAt` with this payment. */
async function completed(
  shop: Awaited<ReturnType<typeof fx.shop>>,
  totalOre: number,
  completedAt: Date,
  pay: Pay,
  placedAt = new Date(completedAt.getTime() - 60 * 60_000),
) {
  const c = await fx.customer();
  const o = await fx.placeOrder(shop, c, 'pickup');
  await db()
    .update(restaurantOrders)
    .set({
      status: 'completed',
      itemsSubtotalOre: totalOre,
      deliveryFeeOre: 0,
      serviceFeeOre: 0,
      discountOre: 0,
      totalOre,
      createdAt: placedAt,
      completedAt,
    })
    .where(eq(restaurantOrders.id, o.id));
  const online = pay === 'online';
  const [p] = await db()
    .update(payments)
    .set({
      method: online ? 'online_card' : 'pay_at_pickup',
      status: 'paid',
      amountDueOre: totalOre,
      amountPaidOre: totalOre,
      collectionMethod: online ? null : typeof pay === 'object' ? 'mixed' : pay,
      paidAt: completedAt,
    })
    .where(eq(payments.restaurantOrderId, o.id))
    .returning();
  if (typeof pay === 'object') {
    await db()
      .insert(paymentTransactions)
      .values([
        {
          paymentId: p!.id,
          restaurantId: shop.id,
          type: 'terminal_collection',
          amountOre: pay.mixedTerminalOre,
        },
        {
          paymentId: p!.id,
          restaurantId: shop.id,
          type: 'cash_collection',
          amountOre: totalOre - pay.mixedTerminalOre,
        },
      ]);
  }
  return { orderId: o.id, paymentId: p!.id };
}

async function setOption(key: string, value: number | null) {
  await db().delete(appSettings).where(eq(appSettings.key, key));
  if (value !== null) await db().insert(appSettings).values({ key, value, version: 1 });
  clearSettingsCache();
}

/** The CSV as rows: header block, then the column row and one row per seller. */
function parse(text: string) {
  expect(text.charCodeAt(0)).toBe(0xfeff);
  const rows = parseCsv(text);
  const at = rows.findIndex((r) => r[0] === 'merchantId');
  const header = Object.fromEntries(rows.slice(0, at).map((r) => [r[0], r[1]]));
  const columns = rows[at]!;
  const sellers = rows
    .slice(at + 1)
    .map((r) => Object.fromEntries(columns.map((c, i) => [c, r[i] ?? ''])));
  return { header, columns, sellers };
}

let superA: Awaited<ReturnType<typeof admin>>;
let support: Awaited<ReturnType<typeof admin>>;
let A: { merchantId: string; r1: string; r2: string };
let B: { merchantId: string };
let quiet: { merchantId: string };

beforeAll(async () => {
  superA = await admin('super');
  support = await admin('support');

  // Merchant A: two restaurants, bank details and an address.
  const a1 = await fx.shop('Dac7 Alpha');
  const a2 = await fx.shop('Dac7 Alpha Two');
  // Its staff roles belong to the old merchant (a composite FK): drop them, then move it.
  await db()
    .delete(membershipRestaurantRoles)
    .where(eq(membershipRestaurantRoles.restaurantId, a2.id));
  await db()
    .update(restaurants)
    .set({ merchantId: a1.merchantId })
    .where(eq(restaurants.id, a2.id));
  await db()
    .update(merchants)
    .set({
      addressStreet: 'Algade 1',
      addressPostcode: '5000',
      addressCity: 'Odense C',
      bankAccountEnc: encrypt(TEST_ENCRYPTION_KEY, '1234 0012345678'),
    })
    .where(eq(merchants.id, a1.merchantId));
  A = { merchantId: a1.merchantId, r1: a1.id, r2: a2.id };

  // Q2 by Copenhagen time (UTC still says 31 March), cash; refunded in Q4.
  const first = await completed(a1, 10_000, local(`${Y}-04-01`, '00:30'), 'cash');
  // New Year: 00:30 on 1 January is this year (UTC: the year before); placed the year before.
  await completed(a2, 20_000, local(`${Y}-01-01`, '00:30'), 'terminal');
  // 23:30 on 31 December: Q4 of this year.
  await completed(a1, 30_000, local(`${Y}-12-31`, '23:30'), 'online');
  // 00:30 on 1 January next year: not this year (UTC: still this year); placed this year.
  await completed(a1, 5_000, local(`${Y + 1}-01-01`, '00:30'), 'cash');
  // Split payment: 30 kr by terminal, 50 kr cash.
  await completed(a1, 8_000, local(`${Y}-07-15`, '12:00'), { mixedTerminalOre: 3_000 });
  await db()
    .insert(refunds)
    .values({
      paymentId: first.paymentId,
      restaurantOrderId: first.orderId,
      restaurantId: a1.id,
      amountOre: 4_000,
      reason: 'Cold food',
      createdAt: local(`${Y}-11-10`, '12:00'),
    });

  // Merchant B: a formula in the legal name, no address, no bank details.
  // Suspended since: sellers with orders in the year stay in the file.
  const b = await fx.shop('Dac7 Beta');
  await completed(b, 10_000, local(`${Y}-06-01`, '18:00'), 'cash');
  await db()
    .update(merchants)
    .set({ legalName: '=HYPERLINK("http://evil.example","x") ApS', status: 'suspended' })
    .where(eq(merchants.id, b.merchantId));
  B = { merchantId: b.merchantId };

  // A merchant whose only order is not completed: not a seller.
  const q = await fx.shop('Dac7 Quiet');
  await fx.placeOrder(q, await fx.customer(), 'pickup');
  await db()
    .update(restaurantOrders)
    .set({ createdAt: local(`${Y}-05-05`, '12:00') })
    .where(eq(restaurantOrders.restaurantId, q.id));
  quiet = { merchantId: q.merchantId };
});

// Each test starts with fresh rate-limit counters.
beforeEach(async () => {
  await infra.deps.redis.flushall();
});

describe('DAC7 export · access', () => {
  it('limits the codes an admin can try, before looking at them', async () => {
    const guesser = await admin('super');
    for (let i = 0; i < 10; i++) {
      expect((await guesser.exportCsv(`year=${Y}`, '000000')).status).toBe(401);
    }
    expect((await guesser.exportCsv(`year=${Y}`)).status).toBe(429);
  });

  it('super only, with a fresh TOTP code; an open year needs an audited override', async () => {
    const forbidden = await support.exportCsv(`year=${Y}`);
    expect(forbidden.status).toBe(403);

    const noCode = await superA.exportCsv(`year=${Y}`, null);
    expect(noCode.status).toBe(401);
    expect(JSON.parse(noCode.body as string).code).toBe('TOTP_REQUIRED');
    const wrong = await superA.exportCsv(`year=${Y}`, totpCode(superA.secret, timeStep() - 10));
    expect(wrong.status).toBe(401);
    expect(JSON.parse(wrong.body as string).code).toBe('TOTP_INVALID');

    // The code used once (e.g. to sign in) is refused the second time.
    const code = totpCode(superA.secret, timeStep());
    await db()
      .update(adminUsers)
      .set({ totpLastStep: timeStep() })
      .where(eq(adminUsers.userId, superA.id));
    const replay = await request(app)
      .get(`/api/v1/admin/exports/dac7?year=${Y}`)
      .set('Authorization', superA.bearer)
      .set('x-totp-code', code);
    expect(replay.status).toBe(401);

    const open = await superA.exportCsv(`year=${CURRENT}`);
    expect(open.status).toBe(422);
    expect(JSON.parse(open.body as string).code).toBe('DAC7_PERIOD_INCOMPLETE');
    expect(
      (await superA.exportCsv(`year=${CURRENT + 1}&override=true&reason=Testing the export`))
        .status,
    ).toBe(422);
    expect((await superA.exportCsv(`year=${CURRENT}&override=true`)).status).toBe(400);
    expect((await superA.exportCsv(`year=${CURRENT}&override=true&reason=short`)).status).toBe(400);
    expect((await superA.exportCsv(`year=2000`)).status).toBe(400);
    expect((await superA.exportCsv(`year=${Y}&extra=1`)).status).toBe(400);

    const overridden = await superA.exportCsv(
      `year=${CURRENT}&override=true&reason=Auditor wants a preview`,
    );
    expect(overridden.status).toBe(200);
    expect(parse(overridden.body as string).header.override).toBe('yes: Auditor wants a preview');

    const entries = await db()
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.action, 'dac7.exported'), eq(auditLogs.actorUserId, superA.id)));
    expect(entries).toHaveLength(1);
    expect(entries[0]!.entityId).toBe(String(CURRENT));
    expect(entries[0]!.reason).toBe('Auditor wants a preview');
    expect(entries[0]!.after).toMatchObject({ year: CURRENT, override: true });
    const failures = await db()
      .select()
      .from(auditLogs)
      .where(
        and(eq(auditLogs.action, 'auth.step_up_failed'), eq(auditLogs.actorUserId, superA.id)),
      );
    expect(failures.map((f) => f.reason).sort()).toEqual(['totp_invalid', 'totp_replay']);
  });
});

describe('DAC7 export · the file', () => {
  it('one row per seller, quarters in Copenhagen time, refunds in their quarter, fees 0', async () => {
    const res = await superA.exportCsv(`year=${Y}`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(res.headers['content-disposition']).toBe(`attachment; filename="dac7-${Y}.csv"`);
    expect(res.headers['cache-control']).toBe('private, no-store');

    const { header, columns, sellers } = parse(res.body as string);
    expect(columns).toEqual([...DAC7_COLUMNS]);
    expect(header.reportingYear).toBe(String(Y));
    expect(header['dac7.consideration_basis']).toBe('all');
    expect(header['dac7.period_date']).toBe('completed_at');
    expect(header['dac7.exclusions']).toBe('none');
    expect(header.override).toBe('no');
    expect(Number(header.sellers)).toBe(sellers.length);

    const ids = sellers.map((s) => s.merchantId);
    expect(ids).toEqual([...ids].sort());
    expect(ids).not.toContain(quiet.merchantId);

    const a = sellers.find((s) => s.merchantId === A.merchantId)!;
    expect(a).toMatchObject({
      legalName: 'Dac7 Alpha ApS',
      tinCountry: 'DK',
      addressStreet: 'Algade 1',
      addressCountry: 'DK',
      bankRegNo: '1234',
      bankAccountNo: '0012345678',
      missingFields: '',
      excludedReason: '',
      year_gross: '680,00',
      year_refunds: '40,00',
      year_net: '640,00',
      year_activities: '4',
      year_fees: '0,00',
      q1_gross: '200,00',
      q1_activities: '1',
      q2_gross: '100,00',
      q2_refunds: '0,00',
      q3_gross: '80,00',
      q4_gross: '300,00',
      q4_refunds: '40,00',
      q4_net: '260,00',
      cod_cash_gross: '150,00',
      cod_cash_refunds: '40,00',
      cod_terminal_gross: '230,00',
      online_gross: '300,00',
      online_refunds: '0,00',
    });
    expect(a.tin).toBe(a.businessRegistrationNumber);
    expect(a.restaurants!.split(' | ').sort()).toEqual(
      [`${A.r1}:Dac7 Alpha`, `${A.r2}:Dac7 Alpha Two`].sort(),
    );
    for (const q of [1, 2, 3, 4]) expect(a[`q${q}_fees`]).toBe('0,00');

    const b = sellers.find((s) => s.merchantId === B.merchantId)!;
    // Neutralised: a spreadsheet shows the text instead of running the formula.
    expect(b.legalName).toBe(`'=HYPERLINK("http://evil.example","x") ApS`);
    expect(b.merchantStatus).toBe('suspended');
    expect(b.missingFields).toBe('addressStreet,addressPostcode,addressCity,bankAccount');
    expect(b.bankRegNo).toBe('');
    expect(b.q2_gross).toBe('100,00');

    // The audit entry names the year and the count, never CVRs, bank numbers or amounts.
    const [entry] = await db()
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.action, 'dac7.exported'), eq(auditLogs.entityId, String(Y))));
    const stored = JSON.stringify(entry);
    expect(stored).not.toContain('0012345678');
    expect(stored).not.toContain(a.tin);
    expect(stored).not.toContain('68000');
  });

  it('the open legal choices change the figures without a code change', async () => {
    const service = createDac7Service({ db: db(), encryptionKey: TEST_ENCRYPTION_KEY });
    const run = async () => {
      const plan = await service.prepare({ year: Y, override: false, reason: null }, SYSTEM_ACTOR);
      const all: Dac7Seller[] = [];
      for await (const batch of service.sellers(plan)) all.push(...batch);
      return { plan, a: all.find((s) => s.merchantId === A.merchantId)! };
    };
    try {
      // Placement date: the New Year order moves out, next year's (placed 31 Dec) moves in.
      await setOption(DAC7_PERIOD_SETTING, 1);
      const placed = await run();
      let { a } = placed;
      expect(placed.plan.options.periodDate).toBe('placed_at');
      expect(a.year.grossOre).toBe(10_000 + 30_000 + 8_000 + 5_000);
      expect(a.year.activities).toBe(4);
      await setOption(DAC7_PERIOD_SETTING, null);

      // Online only: the COD columns stay, the totals count online payments.
      await setOption(DAC7_CONSIDERATION_SETTING, 1);
      ({ a } = await run());
      expect(a.year).toEqual({
        grossOre: 30_000,
        refundsOre: 0,
        netOre: 30_000,
        activities: 1,
        feesOre: 0,
      });
      expect(a.byMethod.cod_cash.grossOre).toBe(15_000);
      await setOption(DAC7_CONSIDERATION_SETTING, null);

      // Small sellers flagged, still listed.
      await setOption(DAC7_EXCLUSIONS_SETTING, 1);
      ({ a } = await run());
      expect(a.excludedReason).toBe('small_seller_threshold');
    } finally {
      await setOption(DAC7_PERIOD_SETTING, null);
      await setOption(DAC7_CONSIDERATION_SETTING, null);
      await setOption(DAC7_EXCLUSIONS_SETTING, null);
    }
  });

  it('reads sellers in keyset batches: every seller once, in id order', async () => {
    const one = createDac7Service({ db: db(), encryptionKey: TEST_ENCRYPTION_KEY, batchSize: 1 });
    const plan = await one.prepare({ year: Y, override: false, reason: null }, SYSTEM_ACTOR);
    const batches: string[][] = [];
    for await (const batch of one.sellers(plan)) batches.push(batch.map((s) => s.merchantId));
    expect(batches.every((b) => b.length === 1)).toBe(true);
    const ids = batches.flat();
    expect(ids).toHaveLength(plan.sellerCount);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual([...ids].sort());
    expect(ids).toEqual(expect.arrayContaining([A.merchantId, B.merchantId]));

    // The commission column is held at 0 by the database itself (D1).
    await expect(
      db()
        .update(restaurantOrders)
        .set({ marketplaceCommissionOre: 1 })
        .where(inArray(restaurantOrders.restaurantId, [A.r1])),
    ).rejects.toThrow();
  });
});

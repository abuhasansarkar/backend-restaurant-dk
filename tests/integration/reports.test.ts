import { eq, inArray } from 'drizzle-orm';
import type { Express } from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { refunds } from '../../src/models/delivery.js';
import { restaurants } from '../../src/models/merchants.js';
import { restaurantOrders } from '../../src/models/orders.js';
import { merchantStatements } from '../../src/models/reports.js';
import { createAccessService } from '../../src/services/access.service.js';
import {
  createMembershipService,
  type MembershipService,
} from '../../src/services/membership.service.js';
import {
  businessDateOf,
  createReportService,
  lastClosedPeriod,
  monthRange,
} from '../../src/services/report.service.js';
import { createTokenService } from '../../src/services/token.service.js';
import { copenhagenToUtc } from '../../src/utils/time.js';
import { createOrderFixtures, type Shop } from '../helpers/order-fixtures.js';
import { startTestInfra, testConfig, type TestInfra } from '../helpers/test-app.js';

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
const { shop, customer, placeOrder, orderRow, acceptedDelivery, onTheRoad, driverApi } = fx;

type Role = 'owner' | 'manager' | 'cashier' | 'kitchen' | 'driver';
/** /merchant/restaurants/:id/reports as a staff role. */
const reports = (s: Shop, path: string, role: Role = 'manager') =>
  request(app)
    .get(`/api/v1/merchant/restaurants/${s.id}/reports${path}`)
    .set('Authorization', s.staff[role].bearer);

const binary = (res: request.Response, cb: (err: Error | null, body: Buffer) => void) => {
  const chunks: Buffer[] = [];
  res.on('data', (c: Buffer) => chunks.push(c));
  res.on('end', () => cb(null, Buffer.concat(chunks)));
};

async function completedPickup(s: Shop, paidOre: number) {
  const o = await placeOrder(s, await customer(), 'pickup');
  expect(
    (await s.api('post', `/${o.id}/accept`, 'kitchen', { prepMinutes: 10, version: 1 })).status,
  ).toBe(200);
  await fx.markReady(s, o.id);
  const paid = await s.api('post', `/${o.id}/mark-paid`, 'cashier', {
    method: 'cash',
    amountOre: paidOre,
  });
  expect(paid.status, JSON.stringify(paid.body)).toBe(200);
  const { version } = await orderRow(o.id);
  const handed = await s.api('post', `/${o.id}/status`, 'cashier', { to: 'picked_up', version });
  expect(handed.status, JSON.stringify(handed.body)).toBe(200);
  expect((await orderRow(o.id)).status).toBe('completed');
  return o;
}

async function completedDelivery(s: Shop, collection: object) {
  const { o } = await acceptedDelivery(s, { ready: true });
  const id = await onTheRoad(s, o.id);
  const res = await driverApi(s.staff.driver.bearer)('post', `/tasks/${id}/complete`, collection);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return o;
}

/** One shop with: a paid pickup (+2 kr tip, 15 kr refunded), a delivered order, a rejected and an open one. */
async function shopWithDay() {
  const s = await shop('Rapport Pizza');
  const pickup = await completedPickup(s, 10200);
  const refund = await s.api('post', `/${pickup.id}/refunds`, 'manager', {
    amountOre: 1500,
    reason: 'Manglende dip',
  });
  expect(refund.status, JSON.stringify(refund.body)).toBe(201);
  const delivery = await completedDelivery(s, { method: 'cash', collectedAmountOre: 12900 });
  const rejected = await placeOrder(s, await customer(), 'pickup');
  await s.api('post', `/${rejected.id}/reject`, 'manager', { reason: 'too_busy', version: 1 });
  const open = await placeOrder(s, await customer(), 'pickup');
  return { s, ids: [pickup.id, delivery.id, rejected.id, open.id] };
}

describe('reports · totals equal the orders', () => {
  let day: Awaited<ReturnType<typeof shopWithDay>>;
  beforeAll(async () => {
    day = await shopWithDay();
  });

  it('summary: sales are completed orders; refunds, VAT, payments and a filled series', async () => {
    const { s, ids } = day;
    const res = await reports(s, '/summary');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.headers['cache-control']).toContain('no-store');

    const rows = await infra.deps.db
      .select()
      .from(restaurantOrders)
      .where(inArray(restaurantOrders.id, ids));
    const done = rows.filter((r) => r.status === 'completed');
    const sum = (f: (r: (typeof rows)[number]) => number) => done.reduce((a, r) => a + f(r), 0);
    const gross = sum((r) => r.totalOre);
    expect(gross).toBe(10000 + 12900);
    expect(res.body).toMatchObject({
      orders: {
        total: 4,
        completed: 2,
        lost: 1,
        open: 1,
        lostOre: 10000,
        byStatus: { completed: 2, rejected: 1, placed: 1 },
      },
      grossOre: gross,
      itemsOre: sum((r) => r.itemsSubtotalOre),
      deliveryFeesOre: 2900,
      discountsOre: 0,
      refundsOre: 1500,
      processingFeesOre: 0,
      commissionOre: 0,
      netOre: gross - 1500,
      averageOrderOre: Math.round(gross / 2),
      payments: { cashOre: 10200 + 12900, terminalOre: 0, tipsOre: 200, uncollectedOre: 0 },
      groupBy: 'day',
    });
    // VAT per rate = the orders' own breakdowns.
    const vatSum = done.flatMap((r) => r.vatBreakdown).reduce((a, v) => a + v.vatOre, 0);
    expect(res.body.vat.reduce((a: number, v: { vatOre: number }) => a + v.vatOre, 0)).toBe(vatSum);
    expect(res.body.vat.reduce((a: number, v: { grossOre: number }) => a + v.grossOre, 0)).toBe(
      gross,
    );
    // Seven days, today with the orders.
    expect(res.body.series).toHaveLength(7);
    expect(res.body.series.at(-1)).toEqual({
      bucket: businessDateOf(new Date()),
      orders: 4,
      completed: 2,
      grossOre: gross,
    });
    const month = await reports(s, '/summary?groupBy=month');
    expect(month.body.series.at(-1)).toMatchObject({ orders: 4, grossOre: gross });
  });

  it('items, fulfilment, cancellations, drivers', async () => {
    const { s } = day;
    const items = await reports(s, '/items');
    expect(items.body).toMatchObject({ totalQty: 2, totalRevenueOre: 20000 });
    expect(items.body.items).toEqual([
      {
        itemId: s.dish.id,
        kind: 'item', // F28: 'combo' rows carry the combo id
        name: 'Ret',
        nameEn: null,
        qty: 2,
        revenueOre: 20000,
        orders: 2,
        share: 1,
      },
    ]);

    const ful = await reports(s, '/fulfilment');
    type Kind = Record<string, unknown>;
    const byKind = Object.fromEntries(
      (ful.body.fulfilment as Kind[]).map((f) => [f.fulfilment as string, f]),
    ) as Record<'delivery' | 'pickup', Kind>;
    expect(byKind.delivery).toMatchObject({
      orders: 1,
      completed: 1,
      lost: 0,
      grossOre: 12900,
      averageOrderOre: 12900,
    });
    expect(byKind.delivery.averageMinutesToDoor).toEqual(expect.any(Number));
    expect(byKind.pickup).toMatchObject({ orders: 3, completed: 1, lost: 1, grossOre: 10000 });
    expect(byKind.pickup.averagePrepMinutes).toEqual(expect.any(Number));
    expect(byKind.pickup.deliveredOnTimeRate).toBeNull();

    const cancels = await reports(s, '/cancellations');
    expect(cancels.body).toMatchObject({
      orders: 4,
      lost: 1,
      lostRate: 0.25,
      lostOre: 10000,
      byStatus: { rejected: 1 },
      byReason: [{ status: 'rejected', reason: 'too_busy', count: 1, lostOre: 10000 }],
    });
    expect(cancels.body.recent).toHaveLength(1);
    expect(JSON.stringify(cancels.body)).not.toMatch(/\+45/); // no phone numbers

    const drivers = await reports(s, '/drivers');
    expect(drivers.body.drivers).toEqual([
      expect.objectContaining({
        driverUserId: s.staff.driver.id,
        name: 'Rapport Pizza-driver',
        assignments: 1,
        delivered: 1,
        failed: 0,
        successRate: 1,
      }),
    ]);
  });

  it('orders CSV (owner): Danish format, one line per order, names but no phones', async () => {
    const { s, ids } = day;
    const res = await reports(s, '/orders.csv', 'owner');
    expect(res.status, res.text).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/csv/);
    expect(res.headers['content-disposition']).toMatch(/attachment; filename="ordrer-.*\.csv"/);
    expect(res.text.charCodeAt(0)).toBe(0xfeff);
    const lines = res.text.slice(1).trimEnd().split('\r\n');
    expect(lines[0]).toMatch(/^Forretningsdag;Dato;Tid;Ordrenr\./);
    expect(lines).toHaveLength(1 + ids.length);
    const { orderNumber } = await orderRow(ids[1]!);
    const delivered = lines.find((l) => l.includes(orderNumber))!;
    expect(delivered).toContain(';Levering;Gennemført;');
    expect(delivered).toContain(';129,00;');
    expect(res.text).not.toMatch(/\+45\d/);
    expect((await reports(s, '/orders.csv?lang=en', 'owner')).text).toContain(';completed;');
  });

  it('managers read reports; exports and statements are the owner’s; kitchen and cashiers see none', async () => {
    const { s } = day;
    expect((await reports(s, '/summary', 'owner')).status).toBe(200);
    for (const path of ['/orders.csv', '/statements']) {
      const res = await reports(s, path, 'manager');
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('FORBIDDEN');
    }
    for (const role of ['cashier', 'kitchen', 'driver'] as const) {
      expect((await reports(s, '/summary', role)).status).toBe(403);
    }
    // Another restaurant's orders never count, and its reports are not found for this owner.
    const other = await shop();
    expect((await reports(other, '/summary')).body.orders.total).toBe(0);
    expect(
      (await reports(other, '/summary', 'owner').set('Authorization', s.staff.owner.bearer)).status,
    ).toBe(404);
  });
});

describe('reports · business day cut-off', () => {
  it('an order at 03:30 counts to the day before; one at 04:30 to the new day', async () => {
    const s = await shop();
    const late = await placeOrder(s, await customer(), 'pickup');
    const early = await placeOrder(s, await customer(), 'pickup');
    const db = infra.deps.db;
    await db
      .update(restaurantOrders)
      .set({ createdAt: copenhagenToUtc('2026-11-11', 3 * 60 + 30) })
      .where(eq(restaurantOrders.id, late.id));
    await db
      .update(restaurantOrders)
      .set({ createdAt: copenhagenToUtc('2026-11-11', 4 * 60 + 30) })
      .where(eq(restaurantOrders.id, early.id));
    const day = async (d: string) =>
      (await reports(s, `/summary?from=${d}&to=${d}`)).body.orders.total;
    expect(await day('2026-11-10')).toBe(1);
    expect(await day('2026-11-11')).toBe(1);
    expect(await day('2026-11-12')).toBe(0);
    const csv = await reports(s, '/orders.csv?from=2026-11-10&to=2026-11-10', 'owner');
    const [, line] = csv.text.slice(1).split('\r\n');
    expect(line!.split(';').slice(0, 3)).toEqual(['2026-11-10', '2026-11-11', '03:30']);
  });
});

describe('reports · monthly statements', () => {
  const period = lastClosedPeriod();
  const { from, to } = monthRange(period);
  const mid = copenhagenToUtc(from, 14 * 24 * 60 + 12 * 60); // the 15th, 12:00

  /** A shop that joined before last month, with a completed order and a refund in it. */
  async function shopLastMonth() {
    const s = await shop('Opgørelse Grill');
    const db = infra.deps.db;
    await db
      .update(restaurants)
      .set({ createdAt: copenhagenToUtc(from, -60 * 24 * 40) })
      .where(eq(restaurants.id, s.id));
    const o = await completedPickup(s, 10000);
    await s.api('post', `/${o.id}/refunds`, 'manager', { amountOre: 500, reason: 'Kold pizza' });
    await db.update(restaurantOrders).set({ createdAt: mid }).where(eq(restaurantOrders.id, o.id));
    await db.update(refunds).set({ createdAt: mid }).where(eq(refunds.restaurantOrderId, o.id));
    return s;
  }

  it('lists closed months; a month is made on first view and then frozen', async () => {
    const s = await shopLastMonth();
    const list = await reports(s, '/statements', 'owner');
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.items[0]).toMatchObject({ period, from, to, generated: false, netOre: null });
    expect(list.body.items.length).toBeGreaterThanOrEqual(2);

    const first = await reports(s, `/statements/${period}`, 'owner');
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body).toMatchObject({
      period,
      from,
      to,
      merchant: { legalName: 'Opgørelse Grill ApS', cvr: expect.stringMatching(/^\d{8}$/) },
      restaurant: { name: 'Opgørelse Grill', address: 'Testvej 1, 5000 Odense C' },
      orders: { completed: 1 },
      grossOre: 10000,
      refundsOre: 500,
      commissionOre: 0,
      processingFeesOre: 0,
      netOre: 9500,
    });

    // A later order moved into that month does not change the frozen statement.
    const extra = await completedPickup(s, 10000);
    await infra.deps.db
      .update(restaurantOrders)
      .set({ createdAt: mid })
      .where(eq(restaurantOrders.id, extra.id));
    const again = await reports(s, `/statements/${period}`, 'owner');
    expect(again.body).toMatchObject({ grossOre: 10000, generatedAt: first.body.generatedAt });
    expect((await reports(s, '/statements', 'owner')).body.items[0]).toMatchObject({
      generated: true,
      grossOre: 10000,
      netOre: 9500,
    });

    const pdf = await reports(s, `/statements/${period}.pdf`, 'owner').buffer(true).parse(binary);
    expect(pdf.status).toBe(200);
    expect(pdf.headers['content-type']).toBe('application/pdf');
    expect(pdf.headers['content-disposition']).toContain(`opgoerelse-${period}.pdf`);
    const text = (pdf.body as Buffer).toString('latin1');
    expect(text.startsWith('%PDF-1.4')).toBe(true);
    expect(text).toContain('Opg\xf8relse Grill ApS');
    expect(text).toContain('95,00');
  });

  it('the current month is open (409); before the restaurant joined there is none (404)', async () => {
    const s = await shop();
    const current = businessDateOf(new Date()).slice(0, 7);
    const open = await reports(s, `/statements/${current}`, 'owner');
    expect(open.status).toBe(409);
    expect(open.body.code).toBe('STATEMENT_PERIOD_OPEN');
    expect((await reports(s, `/statements/${period}`, 'owner')).status).toBe(404);
    expect((await reports(s, '/statements', 'owner')).body.items).toEqual([]);
    expect((await reports(s, '/statements/2026-13', 'owner')).status).toBe(400);
  });

  it('the monthly job makes last month’s statements once', async () => {
    const s = await shopLastMonth();
    const service = createReportService({ db: infra.deps.db });
    const run = await service.generateDue();
    expect(run.period).toBe(period);
    expect(run.generated).toBeGreaterThanOrEqual(1);
    const [stored] = await infra.deps.db
      .select()
      .from(merchantStatements)
      .where(eq(merchantStatements.restaurantId, s.id));
    expect(stored).toMatchObject({ period, figures: { grossOre: 10000, netOre: 9500 } });
    expect((await service.generateDue()).generated).toBe(0);
  });
});

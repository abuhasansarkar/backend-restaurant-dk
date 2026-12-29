import { and, eq } from 'drizzle-orm';
import type { Express } from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { auditLogs } from '../../src/models/audit.js';
import { driverShifts, paymentTransactions } from '../../src/models/delivery.js';
import { outbox } from '../../src/models/platform.js';
import { createAccessService } from '../../src/services/access.service.js';
import {
  createMembershipService,
  type MembershipService,
} from '../../src/services/membership.service.js';
import { runShiftAutoEnd } from '../../src/services/payment.service.js';
import { createTokenService } from '../../src/services/token.service.js';
import { parseCsv } from '../../src/utils/csv.js';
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
const { shop, customer, placeOrder, paymentOf, bearerFor, driverApi, acceptedDelivery, onTheRoad } =
  fx;

type Role = 'owner' | 'manager' | 'cashier' | 'kitchen' | 'driver';

/** /api/v1/merchant/restaurants/:id + path, as a role. */
const merchant = (
  s: Shop,
  method: 'get' | 'post',
  path: string,
  role: Role = 'manager',
  body?: object,
  headers: Record<string, string> = {},
) => {
  const url = `/api/v1/merchant/restaurants/${s.id}${path}`;
  let r = request(app)[method](url).set('Authorization', s.staff[role].bearer);
  for (const [k, v] of Object.entries(headers)) r = r.set(k, v);
  return body ? r.send(body) : r;
};

/** A pickup order (100 kr), accepted. */
async function acceptedPickup(s: Shop) {
  const o = await placeOrder(s, await customer(), 'pickup');
  const res = await s.api('post', `/${o.id}/accept`, 'kitchen', { prepMinutes: 10, version: 1 });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return o;
}

async function delivered(s: Shop, collection: object) {
  const { o } = await acceptedDelivery(s, { ready: true });
  const id = await onTheRoad(s, o.id);
  const res = await driverApi(s.staff.driver.bearer)('post', `/tasks/${id}/complete`, collection);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return o;
}

describe('payments · paid at the counter', () => {
  it('pickup: a cashier marks it paid once; staff see how and who; never a customer', async () => {
    const s = await shop();
    const placed = await placeOrder(s, await customer(), 'pickup');
    const early = await merchant(s, 'post', `/orders/${placed.id}/mark-paid`, 'cashier', {
      method: 'cash',
      amountOre: 10000,
    });
    expect(early.body).toMatchObject({ code: 'PAYMENT_STATE_CONFLICT' });

    const o = await acceptedPickup(s);
    const c = await customer();
    // A customer (or nobody) cannot reach it.
    const asCustomer = await request(app)
      .post(`/api/v1/merchant/restaurants/${s.id}/orders/${o.id}/mark-paid`)
      .set('Authorization', await bearerFor(c.user.id))
      .send({ method: 'cash', amountOre: 10000 });
    expect([403, 404]).toContain(asCustomer.status);
    const anonymous = await request(app)
      .post(`/api/v1/merchant/restaurants/${s.id}/orders/${o.id}/mark-paid`)
      .send({ method: 'cash', amountOre: 10000 });
    expect(anonymous.status).toBe(401);
    expect(
      (
        await merchant(s, 'post', `/orders/${o.id}/mark-paid`, 'kitchen', {
          method: 'cash',
          amountOre: 10000,
        })
      ).body.permission,
    ).toBe('order.payment.mark_paid');
    expect((await paymentOf(o.id)).status).toBe('unpaid');

    const key = { 'Idempotency-Key': 'counter-paid-00001' };
    const paid = await merchant(
      s,
      'post',
      `/orders/${o.id}/mark-paid`,
      'cashier',
      { method: 'terminal', amountOre: 10000, terminalRef: 'R-55' },
      key,
    );
    expect(paid.status, JSON.stringify(paid.body)).toBe(200);
    expect(paid.body.payment).toMatchObject({
      status: 'paid',
      amountPaidOre: 10000,
      collectionMethod: 'terminal',
      collectionDifferenceOre: 0,
      needsReview: false,
      paidConfirmedBy: 'cashier',
    });
    expect(paid.body.transactions).toEqual([
      expect.objectContaining({
        type: 'terminal_collection',
        amountOre: 10000,
        terminalRef: 'R-55',
      }),
    ]);
    const replay = await merchant(
      s,
      'post',
      `/orders/${o.id}/mark-paid`,
      'cashier',
      { method: 'terminal', amountOre: 10000, terminalRef: 'R-55' },
      key,
    );
    expect(replay.headers['idempotent-replayed']).toBe('true');
    const again = await merchant(s, 'post', `/orders/${o.id}/mark-paid`, 'cashier', {
      method: 'cash',
      amountOre: 10000,
    });
    expect(again.body).toMatchObject({
      status: 409,
      code: 'PAYMENT_STATE_CONFLICT',
      currentStatus: 'paid',
    });

    const [audit] = await infra.deps.db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.action, 'payment.marked_paid'), eq(auditLogs.restaurantId, s.id)));
    expect(audit).toBeDefined();
    const events = await infra.deps.db
      .select()
      .from(outbox)
      .where(
        and(
          eq(outbox.eventType, 'payment.paid'),
          eq(outbox.aggregateId, (await paymentOf(o.id)).id),
        ),
      );
    expect(events).toHaveLength(1);
  });

  it('split payments, tips and short payments', async () => {
    const s = await shop();
    const split = await acceptedPickup(s);
    const res = await merchant(s, 'post', `/orders/${split.id}/mark-paid`, 'cashier', {
      collections: [
        { method: 'cash', amountOre: 4000 },
        { method: 'terminal', amountOre: 6000 },
      ],
    });
    expect(res.body.payment).toMatchObject({ collectionMethod: 'mixed', amountPaidOre: 10000 });
    expect(res.body.transactions).toHaveLength(2);

    const tip = await acceptedPickup(s);
    const tipped = await merchant(s, 'post', `/orders/${tip.id}/mark-paid`, 'cashier', {
      method: 'cash',
      amountOre: 11000,
    });
    expect(tipped.body.payment).toMatchObject({
      amountPaidOre: 10000,
      collectionDifferenceOre: 1000,
      needsReview: false,
    });

    const short = await acceptedPickup(s);
    const shorted = await merchant(s, 'post', `/orders/${short.id}/mark-paid`, 'cashier', {
      method: 'terminal',
      amountOre: 9000,
    });
    expect(shorted.body.payment).toMatchObject({
      amountPaidOre: 9000,
      collectionDifferenceOre: -1000,
      needsReview: true,
    });
  });

  it('delivery orders: only a manager, only when no driver holds it (e.g. paid after a failed run)', async () => {
    const s = await shop();
    const { o } = await acceptedDelivery(s, { ready: true });
    const body = { method: 'cash', amountOre: 12900 };
    expect(
      (await merchant(s, 'post', `/orders/${o.id}/mark-paid`, 'cashier', body)).body.permission,
    ).toBe('payment.manage');
    const id = await onTheRoad(s, o.id);
    expect(
      (await merchant(s, 'post', `/orders/${o.id}/mark-paid`, 'manager', body)).body.code,
    ).toBe('PAYMENT_STATE_CONFLICT');
    await driverApi(s.staff.driver.bearer)('post', `/tasks/${id}/fail`, { reason: 'no_answer' });
    await s.api('post', `/${o.id}/delivery-close`, 'manager', {});
    expect((await paymentOf(o.id)).status).toBe('uncollected');

    const paid = await merchant(s, 'post', `/orders/${o.id}/mark-paid`, 'manager', body);
    expect(paid.status, JSON.stringify(paid.body)).toBe(200);
    expect(paid.body.payment).toMatchObject({ status: 'paid', paidConfirmedBy: 'cashier' });
  });
});

describe('payments · offline refunds', () => {
  it('partial, then full; never more than paid; managers only', async () => {
    const s = await shop();
    const o = await acceptedPickup(s);
    const refund = (amountOre: number, role: Role = 'manager') =>
      merchant(s, 'post', `/orders/${o.id}/refunds`, role, { amountOre, reason: 'Kold pizza' });

    expect((await refund(1000)).body).toMatchObject({ code: 'PAYMENT_STATE_CONFLICT' });
    await merchant(s, 'post', `/orders/${o.id}/mark-paid`, 'cashier', {
      method: 'cash',
      amountOre: 10500, // 5 kr tip: not refundable
    });
    expect((await refund(1000, 'cashier')).body.permission).toBe('payment.manage');

    const first = await refund(2500);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body.refund).toMatchObject({
      amountOre: 2500,
      reason: 'Kold pizza',
      handled: 'offline',
    });
    expect(first.body.order.payment).toMatchObject({
      status: 'partially_refunded',
      amountRefundedOre: 2500,
    });
    expect((await refund(7501)).body).toMatchObject({
      code: 'REFUND_EXCEEDS_PAID',
      refundableOre: 7500,
    });
    const rest = await refund(7500);
    expect(rest.body.order.payment).toMatchObject({ status: 'refunded', amountRefundedOre: 10000 });
    expect(rest.body.order.refunds).toHaveLength(2);
    expect(rest.body.order.transactions.map((t: { amountOre: number }) => t.amountOre)).toEqual([
      10500, -2500, -7500,
    ]);
    expect((await refund(1)).body.code).toBe('PAYMENT_STATE_CONFLICT');

    const events = await infra.deps.db
      .select()
      .from(outbox)
      .where(eq(outbox.eventType, 'refund.recorded'));
    expect(events.filter((e) => (e.payload as { orderId: string }).orderId === o.id)).toHaveLength(
      2,
    );
  });
});

describe('payments · driver cash per shift', () => {
  it('collections → shift ends → manager counts the cash → locked → owner adjusts', async () => {
    const s = await shop();
    const d = driverApi(s.staff.driver.bearer);
    const shift = (await d('post', '/shifts/start', { restaurantId: s.id })).body;

    const o1 = await delivered(s, { method: 'cash', collectedAmountOre: 13000 }); // 1 kr tip
    await delivered(s, {
      method: 'terminal',
      collectedAmountOre: 12900,
      terminalRef: 'T1',
    });
    await delivered(s, {
      collections: [
        { method: 'cash', amountOre: 5000 },
        { method: 'terminal', amountOre: 7900 },
      ],
    });

    const live = await merchant(s, 'get', `/shifts/${shift.id}`);
    expect(live.body).toMatchObject({
      status: 'open',
      collections: 4,
      terminalOre: 20800,
      cash: { expectedOre: 18000, handedInOre: null, differenceOre: null },
    });
    expect(live.body.transactions[0]).toMatchObject({
      type: 'cash_collection',
      amountOre: 13000,
      order: { id: o1.id },
    });
    expect(
      (
        await merchant(s, 'post', `/shifts/${shift.id}/reconcile`, 'manager', {
          handedInCashOre: 18000,
        })
      ).body.code,
    ).toBe('SHIFT_OPEN');

    await d('post', `/shifts/${shift.id}/end`);
    const toDo = await merchant(s, 'get', '/shifts?status=to_reconcile');
    expect(toDo.body.items.map((x: { id: string }) => x.id)).toEqual([shift.id]);
    expect(
      (
        await merchant(s, 'post', `/shifts/${shift.id}/reconcile`, 'cashier', {
          handedInCashOre: 1,
        })
      ).body.permission,
    ).toBe('cash.reconcile');

    const counted = await merchant(s, 'post', `/shifts/${shift.id}/reconcile`, 'manager', {
      handedInCashOre: 17900,
      note: 'Mangler 1 kr',
    });
    expect(counted.status, JSON.stringify(counted.body)).toBe(200);
    expect(counted.body).toMatchObject({
      status: 'reconciled',
      needsReview: true,
      note: 'Mangler 1 kr',
      cash: {
        expectedOre: 18000,
        handedInOre: 17900,
        differenceOre: -100,
        adjustedDifferenceOre: -100,
      },
    });
    expect(
      (
        await merchant(s, 'post', `/shifts/${shift.id}/reconcile`, 'manager', {
          handedInCashOre: 18000,
        })
      ).body.code,
    ).toBe('SHIFT_LOCKED');

    // A late collection cannot land in the locked shift: the next one opens automatically.
    const late = await delivered(s, { method: 'cash', collectedAmountOre: 12900 });
    const [tx] = await infra.deps.db
      .select()
      .from(paymentTransactions)
      .where(eq(paymentTransactions.paymentId, (await paymentOf(late.id)).id));
    expect(tx!.shiftId).not.toBe(shift.id);
    const [auto] = await infra.deps.db
      .select()
      .from(driverShifts)
      .where(eq(driverShifts.id, tx!.shiftId!));
    expect(auto).toMatchObject({ startedBy: 'auto', endedAt: null });

    const adjust = { amountOre: 100, reason: 'Fundet i tasken' };
    expect(
      (await merchant(s, 'post', `/shifts/${shift.id}/adjustments`, 'manager', adjust)).body
        .permission,
    ).toBe('cash.adjust');
    const fixed = await merchant(s, 'post', `/shifts/${shift.id}/adjustments`, 'owner', adjust);
    expect(fixed.status, JSON.stringify(fixed.body)).toBe(201);
    expect(fixed.body.cash).toMatchObject({ adjustmentsOre: 100, adjustedDifferenceOre: 0 });
    expect(fixed.body.transactions.at(-1)).toMatchObject({
      type: 'adjustment',
      amountOre: 100,
      order: null,
      reason: 'Fundet i tasken',
    });
    const reconciled = await merchant(s, 'get', '/shifts?status=reconciled');
    expect(reconciled.body.items.map((x: { id: string }) => x.id)).toEqual([shift.id]);
    expect((await merchant(s, 'get', '/shifts?date=2020-01-01')).body.items).toEqual([]);

    // The shift may disappear later (driver account deleted): the money rows stay.
    await infra.deps.db.delete(driverShifts).where(eq(driverShifts.id, shift.id));
    const left = await infra.deps.db
      .select()
      .from(paymentTransactions)
      .where(eq(paymentTransactions.restaurantId, s.id));
    expect(left.filter((t) => t.type === 'adjustment')).toEqual([
      expect.objectContaining({ shiftId: null, amountOre: 100 }),
    ]);
  });

  it('adjusting needs a reconciled shift; forgotten shifts are ended and flagged', async () => {
    const s = await shop();
    const d = driverApi(s.staff.driver.bearer);
    const shift = (await d('post', '/shifts/start', { restaurantId: s.id })).body;
    expect(
      (
        await merchant(s, 'post', `/shifts/${shift.id}/adjustments`, 'owner', {
          amountOre: 100,
          reason: 'Test',
        })
      ).body.code,
    ).toBe('SHIFT_NOT_RECONCILED');

    expect(
      await runShiftAutoEnd(infra.deps.db, new Date(Date.now() + 15 * 3_600_000)),
    ).toBeGreaterThanOrEqual(1);
    const ended = await merchant(s, 'get', `/shifts/${shift.id}`);
    expect(ended.body).toMatchObject({ status: 'ended', endedBy: 'auto', needsReview: true });
    const other = await shop();
    expect((await merchant(other, 'get', `/shifts/${shift.id}`)).status).toBe(404);
  });
});

describe('payments · summary', () => {
  it('totals equal the sum of the orders; commission is always 0', async () => {
    const s = await shop();
    const paid = await acceptedPickup(s);
    await merchant(s, 'post', `/orders/${paid.id}/mark-paid`, 'cashier', {
      method: 'cash',
      amountOre: 10200,
    });
    await merchant(s, 'post', `/orders/${paid.id}/refunds`, 'manager', {
      amountOre: 1500,
      reason: 'Manglende dip',
    });
    await acceptedPickup(s); // unpaid
    const rejected = await placeOrder(s, await customer(), 'pickup');
    await s.api('post', `/${rejected.id}/reject`, 'manager', { reason: 'too_busy', version: 1 });
    await delivered(s, { method: 'terminal', collectedAmountOre: 12900 });

    const res = await merchant(s, 'get', '/payments/summary');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      orders: 4,
      paidOre: 10000 + 12900,
      refundedOre: 1500,
      netOre: 10000 + 12900 - 1500,
      outstandingOre: 10000,
      collected: { cashOre: 10200, terminalOre: 12900, totalOre: 23100 },
      tipsOre: 200,
      shortOre: 0,
      commissionOre: 0,
    });
    expect(res.body.byStatus).toMatchObject({
      partially_refunded: { count: 1 },
      paid: { count: 1, amountPaidOre: 12900 },
      unpaid: { count: 1, amountDueOre: 10000 },
      cancelled: { count: 1 },
    });
    // Another restaurant's orders never count; an old range is empty.
    expect((await merchant(await shop(), 'get', '/payments/summary')).body.orders).toBe(0);
    expect(
      (await merchant(s, 'get', '/payments/summary?from=2020-01-01&to=2020-01-31')).body.orders,
    ).toBe(0);
    expect(
      (await merchant(s, 'get', '/payments/summary?from=2020-01-01&to=2020-03-01')).status,
    ).toBe(400);
    expect((await merchant(s, 'get', '/payments/summary', 'cashier')).status).toBe(403);

    // The accountant's CSV: the same orders, Danish spreadsheet format.
    const csv = await merchant(s, 'get', '/payments/export');
    expect(csv.status).toBe(200);
    expect(csv.headers['content-type']).toMatch(/^text\/csv/);
    expect(csv.headers['content-disposition']).toMatch(
      /attachment; filename="betalinger-\d{4}-\d{2}-\d{2}\.csv"/,
    );
    expect(csv.text.charCodeAt(0)).toBe(0xfeff);
    const lines = parseCsv(csv.text);
    expect(lines[0]!.slice(0, 3)).toEqual(['Dato', 'Tid', 'Ordrenr.']);
    expect(lines).toHaveLength(1 + 4);
    const refunded = lines.find((l) => l[5] === 'Delvist refunderet')!;
    // Due, paid, refunded, cash, card, difference.
    expect(refunded.slice(6, 12)).toEqual(['100,00', '100,00', '15,00', '102,00', '0,00', '2,00']);
    expect(lines.find((l) => l[5] === 'Annulleret')).toBeDefined();
    const en = parseCsv((await merchant(s, 'get', '/payments/export?lang=en')).text);
    expect(en[0]![0]).toBe('Date');
    expect(en.some((l) => l[5] === 'partially_refunded')).toBe(true);
    expect((await merchant(s, 'get', '/payments/export', 'cashier')).status).toBe(403);
  });
});

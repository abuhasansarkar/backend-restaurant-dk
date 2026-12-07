import { and, eq, inArray } from 'drizzle-orm';
import type { Express } from 'express';
import request from 'supertest';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ONLINE_ENABLED_SETTING } from '../../src/config/online-payments.js';
import { auditLogs } from '../../src/models/audit.js';
import { couponRedemptions, coupons } from '../../src/models/coupons.js';
import { paymentTransactions } from '../../src/models/delivery.js';
import { paymentAccounts } from '../../src/models/online-payments.js';
import { checkouts } from '../../src/models/orders.js';
import { appSettings, outbox } from '../../src/models/platform.js';
import { createAccessService } from '../../src/services/access.service.js';
import { couponCustomerKey } from '../../src/services/coupon.service.js';
import {
  createMembershipService,
  type MembershipService,
} from '../../src/services/membership.service.js';
import { runPaymentExpiry } from '../../src/services/online-payment.service.js';
import { runOrderLifecycle } from '../../src/services/order.service.js';
import { clearSettingsCache } from '../../src/services/settings.service.js';
import { createTokenService } from '../../src/services/token.service.js';
import { createOrderFixtures, type Client, type Shop } from '../helpers/order-fixtures.js';
import {
  startTestInfra,
  testConfig,
  TEST_PAYMENTS_SECRET,
  type TestInfra,
} from '../helpers/test-app.js';
import { PAYMENT_SANDBOX_SIGNATURE_HEADER } from '../../src/integrations/payments/payment-provider.js';
import { signSandboxPayload } from '../../src/integrations/pos/terminal-provider.js';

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

beforeEach(async () => {
  await infra.deps.db
    .insert(appSettings)
    .values({ key: ONLINE_ENABLED_SETTING, value: 0 })
    .onConflictDoUpdate({ target: appSettings.key, set: { value: 0 } });
  clearSettingsCache();
});

const fx = createOrderFixtures(() => ({ infra, app, memberships }), tokens);
const { shop, customer, client, phone, orderRow, paymentOf } = fx;
type Role = 'owner' | 'manager' | 'cashier' | 'kitchen' | 'driver';

// ---------- helpers ----------

/** /merchant/restaurants/:id/coupons as a staff role. */
const api = (
  s: Shop,
  method: 'get' | 'post' | 'patch' | 'delete',
  path = '',
  body?: object,
  role: Role = 'owner',
) => {
  const url = `/api/v1/merchant/restaurants/${s.id}/coupons${path}`;
  const r = request(app)[method](url).set('Authorization', s.staff[role].bearer);
  return body ? r.send(body) : r;
};

let codeSeq = 0;
/** Creates a coupon (fixed 20 kr unless told otherwise) and returns its view. */
async function makeCoupon(s: Shop, body: Record<string, unknown> = {}) {
  const res = await api(s, 'post', '', {
    code: `TEST-${codeSeq++}`,
    type: 'fixed',
    amountOre: 2000,
    ...body,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as { id: string; code: string; version: number; usedCount: number };
}

const couponRow = async (id: string) =>
  (await infra.deps.db.select().from(coupons).where(eq(coupons.id, id)))[0]!;

/** The shop's 100 kr dish in the cart (pickup unless told), then quote or place with a code. */
async function cartWith(c: Client, ...shops: Shop[]) {
  await c.call('get', '/cart');
  for (const s of shops) {
    expect((await c.call('post', '/cart/items', { itemId: s.dish.id })).status).toBe(201);
  }
}

const group = (
  s: Shop,
  couponCode?: string,
  fulfilment: 'pickup' | 'delivery' = 'pickup',
  paymentMethod?: string,
) => ({
  restaurantId: s.id,
  fulfilment,
  paymentMethod: paymentMethod ?? (fulfilment === 'pickup' ? 'pay_at_pickup' : 'pay_on_delivery'),
  ...(couponCode ? { couponCode } : {}),
});

const place = (c: Client, groups: object[]) =>
  c.call(
    'post',
    '/checkouts',
    { ...(c.jar.has('rdk_guest') ? { contact: { name: 'Gæst' } } : {}), groups },
    { 'Idempotency-Key': `coupon-${uuidv7()}` },
  );

/** One pickup order at the shop with the code; asserts it was placed. */
async function orderWith(s: Shop, c: Client, code?: string) {
  await cartWith(c, s);
  const res = await place(c, [group(s, code)]);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.orders[0] as {
    id: string;
    totalOre: number;
    coupon: { code: string } | null;
    payment: { amountDueOre: number };
  };
}

const redemptionsOf = (couponId: string) =>
  infra.deps.db.select().from(couponRedemptions).where(eq(couponRedemptions.couponId, couponId));

async function checkoutCount() {
  return (await infra.deps.db.select({ id: checkouts.id }).from(checkouts)).length;
}

// ---------- merchant: managing coupons ----------

describe('coupons · merchant management', () => {
  it('create, list, read, update, switch off/on and delete; audited, with events', async () => {
    const s = await shop();
    const created = await api(s, 'post', '', {
      code: ' sommer-10 ',
      type: 'percent',
      percent: 10,
      maxDiscountOre: 5000,
      minSubtotalOre: 10000,
      usageLimit: 50,
      perCustomerLimit: 1,
      fulfilment: 'delivery',
      validUntil: '2030-01-01T00:00:00+01:00',
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body).toMatchObject({
      code: 'SOMMER-10',
      type: 'percent',
      percent: 10,
      amountOre: null,
      maxDiscountOre: 5000,
      fulfilment: 'delivery',
      firstOrderOnly: false,
      active: true,
      status: 'live',
      usedCount: 0,
      version: 1,
      validUntil: '2029-12-31T23:00:00.000Z',
    });
    const id = created.body.id as string;

    const taken = await api(s, 'post', '', { code: 'SOMMER-10', type: 'fixed', amountOre: 500 });
    expect(taken.status).toBe(409);
    expect(taken.body.code).toBe('COUPON_CODE_TAKEN');

    const list = await api(s, 'get', '', undefined, 'manager');
    expect(list.status).toBe(200);
    expect((list.body.items as { id: string }[]).map((c) => c.id)).toEqual([id]);
    expect((await api(s, 'get', `/${id}`)).body).toMatchObject({ id, code: 'SOMMER-10' });

    const stale = await api(s, 'patch', `/${id}`, { version: 2, percent: 15 });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('VERSION_CONFLICT');
    const updated = await api(s, 'patch', `/${id}`, { version: 1, percent: 15 });
    expect(updated.status, JSON.stringify(updated.body)).toBe(200);
    expect(updated.body).toMatchObject({ percent: 15, version: 2 });
    const tooLow = await api(s, 'patch', `/${id}`, {
      version: 2,
      usageLimit: 1,
      perCustomerLimit: 2,
    });
    expect(tooLow.status).toBe(400);
    expect(tooLow.body.errors).toEqual([
      { path: 'perCustomerLimit', message: 'cannot be above usageLimit' },
    ]);
    const otherKind = await api(s, 'patch', `/${id}`, { version: 2, amountOre: 500 });
    expect(otherKind.status).toBe(400);

    const off = await api(s, 'post', `/${id}/deactivate`);
    expect(off.body).toMatchObject({ active: false, status: 'inactive' });
    const on = await api(s, 'post', `/${id}/activate`);
    expect(on.body).toMatchObject({ active: true, status: 'live' });

    expect((await api(s, 'delete', `/${id}`)).status).toBe(204);
    expect((await api(s, 'get', `/${id}`)).status).toBe(404);
    expect((await api(s, 'get')).body.items).toEqual([]);
    // A deleted code can be used again.
    expect(
      (await api(s, 'post', '', { code: 'sommer-10', type: 'fixed', amountOre: 500 })).status,
    ).toBe(201);

    const audits = await infra.deps.db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.entity, 'coupon'), eq(auditLogs.entityId, id)));
    expect(audits.map((a) => a.action).sort()).toEqual(
      [
        'coupon.activated',
        'coupon.created',
        'coupon.deactivated',
        'coupon.deleted',
        'coupon.updated',
      ].sort(),
    );
    expect(audits.every((a) => a.restaurantId === s.id)).toBe(true);
    const events = await infra.deps.db
      .select()
      .from(outbox)
      .where(and(eq(outbox.aggregateId, s.id), eq(outbox.eventType, 'coupon.changed')));
    expect(events).toHaveLength(6);
  });

  it('owners and managers only; another merchant sees nothing; unknown fields are refused', async () => {
    const a = await shop();
    const b = await shop();
    const c = await makeCoupon(a);
    for (const role of ['cashier', 'kitchen', 'driver'] as const) {
      const res = await api(a, 'get', '', undefined, role);
      expect(res.status, role).toBe(403);
    }
    // B's owner on A's restaurant: 404; on B's restaurant with A's coupon: 404.
    const cross = await request(app)
      .get(`/api/v1/merchant/restaurants/${a.id}/coupons/${c.id}`)
      .set('Authorization', b.staff.owner.bearer);
    expect(cross.status).toBe(404);
    expect((await api(b, 'get', `/${c.id}`)).status).toBe(404);
    expect((await api(b, 'patch', `/${c.id}`, { version: 1, amountOre: 1 })).status).toBe(404);
    expect((await api(b, 'delete', `/${c.id}`)).status).toBe(404);
    expect((await couponRow(c.id)).deletedAt).toBeNull();

    const extra = await api(a, 'post', '', {
      code: 'EXTRA',
      type: 'fixed',
      amountOre: 100,
      commission: 5,
    });
    expect(extra.status).toBe(400);
    expect(extra.body.code).toBe('VALIDATION_FAILED');
  });
});

// ---------- checkout ----------

describe('coupons · checkout', () => {
  it('quote and order: discount off the food, VAT split, snapshot, payment, redemption', async () => {
    const s = await shop();
    const coupon = await makeCoupon(s, { code: 'TYVE' });
    const c = await customer();
    await cartWith(c, s);

    await c.call('put', '/cart/address', { providerId: fx.HOME.id });
    const quote = await c.call('post', '/checkouts/quote', {
      groups: [{ restaurantId: s.id, fulfilment: 'delivery', couponCode: 'tyve' }],
    });
    expect(quote.status, JSON.stringify(quote.body)).toBe(200);
    expect(quote.body.groups[0]).toMatchObject({
      itemsSubtotalOre: 10000,
      deliveryFeeOre: 2900,
      discountOre: 2000,
      totalOre: 10900,
      coupon: { code: 'TYVE', discountOre: 2000 },
      couponError: null,
    });
    expect(quote.body.totalOre).toBe(10900);
    expect(quote.body.groups[0].vatBreakdown).toEqual([
      { rateBp: 2500, grossOre: 10900, vatOre: 2180 },
    ]);

    const res = await place(c, [group(s, 'tyve', 'delivery')]);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const order = res.body.orders[0];
    expect(order).toMatchObject({
      totalOre: 10900,
      coupon: { code: 'TYVE' },
      payment: { amountDueOre: 10900 },
    });
    expect(res.body.totalOre).toBe(10900);
    const row = await orderRow(order.id);
    expect(row).toMatchObject({
      discountOre: 2000,
      itemsSubtotalOre: 10000,
      totalOre: 10900,
      marketplaceCommissionOre: 0,
      couponSnapshot: {
        couponId: coupon.id,
        code: 'TYVE',
        type: 'fixed',
        amountOre: 2000,
        percent: null,
        maxDiscountOre: null,
      },
    });
    const vatGross = row.vatBreakdown.reduce((sum, v) => sum + v.grossOre, 0);
    expect(vatGross).toBe(row.totalOre);
    expect((await paymentOf(order.id)).amountDueOre).toBe(10900);

    const [redemption] = await redemptionsOf(coupon.id);
    expect(redemption).toMatchObject({
      restaurantOrderId: order.id,
      restaurantId: s.id,
      discountOre: 2000,
      releasedAt: null,
      customerKey: couponCustomerKey(c.user.phoneE164!),
    });
    expect((await couponRow(coupon.id)).usedCount).toBe(1);
    expect((await api(s, 'get', `/${coupon.id}`)).body.usedCount).toBe(1);

    // The order keeps its terms when the coupon changes; a used coupon's code cannot change.
    const edit = await api(s, 'patch', `/${coupon.id}`, { version: 1, amountOre: 5000 });
    expect(edit.status, JSON.stringify(edit.body)).toBe(200);
    const locked = await api(s, 'patch', `/${coupon.id}`, { version: 2, code: 'NY-KODE' });
    expect(locked.status).toBe(409);
    expect(locked.body.code).toBe('COUPON_LOCKED');
    expect(await orderRow(order.id)).toMatchObject({
      discountOre: 2000,
      totalOre: 10900,
      couponSnapshot: { amountOre: 2000 },
    });
    // The customer sees the code on the order.
    const mine = await c.call('get', `/checkouts/${res.body.id}`);
    expect(mine.body.orders[0].coupon).toEqual({ code: 'TYVE' });
  });

  it('percent with a cap, and a fixed coupon never above the food subtotal', async () => {
    const s = await shop();
    await makeCoupon(s, {
      code: 'HALV',
      type: 'percent',
      percent: 50,
      maxDiscountOre: 3000,
      amountOre: undefined,
    });
    await makeCoupon(s, { code: 'STOR', amountOre: 50_000 });
    const c = await customer();
    await cartWith(c, s);
    const q = (code: string) =>
      c.call('post', '/checkouts/quote', {
        groups: [{ restaurantId: s.id, fulfilment: 'pickup', couponCode: code }],
      });
    expect((await q('HALV')).body.groups[0]).toMatchObject({ discountOre: 3000, totalOre: 7000 });
    expect((await q('STOR')).body.groups[0]).toMatchObject({ discountOre: 10000, totalOre: 0 });
  });

  it('without a code nothing changes', async () => {
    const s = await shop();
    const c = await customer();
    const o = await orderWith(s, c);
    expect(o).toMatchObject({ totalOre: 10000, coupon: null, payment: { amountDueOre: 10000 } });
    expect(await orderRow(o.id)).toMatchObject({ discountOre: 0, couponSnapshot: null });
  });

  it('every refusal: the quote explains, placing fails and writes nothing', async () => {
    const s = await shop();
    const other = await shop();
    const past = new Date(Date.now() - 86_400_000).toISOString();
    const future = new Date(Date.now() + 86_400_000).toISOString();
    await makeCoupon(s, { code: 'SLUKKET', active: false });
    await makeCoupon(s, { code: 'GAMMEL', validUntil: past });
    await makeCoupon(s, { code: 'SNART', validFrom: future });
    await makeCoupon(s, { code: 'STOR-ORDRE', minSubtotalOre: 20000 });
    await makeCoupon(s, { code: 'KUN-LEVERING', fulfilment: 'delivery' });
    await makeCoupon(other, { code: 'ANDEN' });
    const c = await customer();
    await cartWith(c, s);

    const cases: [string, number, string][] = [
      ['FINDES-IKKE', 404, 'COUPON_NOT_FOUND'],
      ['ANDEN', 404, 'COUPON_NOT_FOUND'], // another restaurant's code
      ['SLUKKET', 422, 'COUPON_INACTIVE'],
      ['GAMMEL', 422, 'COUPON_EXPIRED'],
      ['SNART', 422, 'COUPON_NOT_STARTED'],
      ['STOR-ORDRE', 422, 'COUPON_MIN_ORDER_NOT_MET'],
      ['KUN-LEVERING', 422, 'COUPON_FULFILMENT_NOT_ALLOWED'],
    ];
    const before = await checkoutCount();
    for (const [code, status, error] of cases) {
      const quote = await c.call('post', '/checkouts/quote', {
        groups: [{ restaurantId: s.id, fulfilment: 'pickup', couponCode: code }],
      });
      expect(quote.status, code).toBe(200);
      expect(quote.body.groups[0], code).toMatchObject({
        discountOre: 0,
        totalOre: 10000,
        coupon: null,
        couponError: { code: error },
      });
      const res = await place(c, [group(s, code)]);
      expect(res.status, code).toBe(status);
      expect(res.body.code, code).toBe(error);
    }
    const min = await c.call('post', '/checkouts/quote', {
      groups: [{ restaurantId: s.id, fulfilment: 'pickup', couponCode: 'STOR-ORDRE' }],
    });
    expect(min.body.groups[0].couponError.minSubtotalOre).toBe(20000);
    expect(await checkoutCount()).toBe(before);
  });

  it('two restaurants: one refused code stops the whole checkout', async () => {
    const a = await shop();
    const b = await shop();
    const ca = await makeCoupon(a, { code: 'ALFA' });
    const c = await customer();
    await cartWith(c, a, b);
    const before = await checkoutCount();
    const res = await place(c, [group(a, 'ALFA'), group(b, 'ALFA')]);
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('COUPON_NOT_FOUND');
    expect(await checkoutCount()).toBe(before);
    expect((await couponRow(ca.id)).usedCount).toBe(0);
    expect(await redemptionsOf(ca.id)).toEqual([]);

    // Each restaurant's code on its own group: both apply.
    await makeCoupon(b, { code: 'BETA', amountOre: 1000 });
    const ok = await place(c, [group(a, 'ALFA'), group(b, 'BETA')]);
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    const totals = (ok.body.orders as { restaurant: { id: string }; totalOre: number }[])
      .map((o) => [o.restaurant.id, o.totalOre])
      .sort();
    expect(totals).toEqual(
      [
        [a.id, 8000],
        [b.id, 9000],
      ].sort(),
    );
    expect(ok.body.totalOre).toBe(17000);
  });
});

// ---------- limits ----------

describe('coupons · limits', () => {
  it('20 checkouts at once on a limit of 5: exactly 5 orders get it', async () => {
    const s = await shop();
    const coupon = await makeCoupon(s, { usageLimit: 5 });
    const buyers = await Promise.all(Array.from({ length: 20 }, () => customer()));
    for (const b of buyers) await cartWith(b, s);
    const results = await Promise.all(buyers.map((b) => place(b, [group(s, coupon.code)])));
    const statuses = results.map((r) => r.status);
    expect(statuses.filter((x) => x === 201)).toHaveLength(5);
    expect(statuses.filter((x) => x === 422)).toHaveLength(15);
    expect(
      results
        .filter((r) => r.status === 422)
        .every((r) => r.body.code === 'COUPON_USAGE_LIMIT_REACHED'),
    ).toBe(true);
    expect((await couponRow(coupon.id)).usedCount).toBe(5);
    expect(await redemptionsOf(coupon.id)).toHaveLength(5);
    expect((await api(s, 'get', `/${coupon.id}`)).body.status).toBe('used_up');
  });

  it('per customer: a signed-in customer and a guest (by verified phone) once each', async () => {
    const s = await shop();
    const coupon = await makeCoupon(s, { perCustomerLimit: 1 });
    const c = await customer();
    await orderWith(s, c, coupon.code);
    await cartWith(c, s);
    const again = await place(c, [group(s, coupon.code)]);
    expect(again.status).toBe(422);
    expect(again.body.code).toBe('COUPON_CUSTOMER_LIMIT_REACHED');

    const p = phone();
    const guest = client({ guestPhone: p });
    await orderWith(s, guest, coupon.code);
    await cartWith(guest, s);
    const guestAgain = await place(guest, [group(s, coupon.code)]);
    expect(guestAgain.body.code).toBe('COUPON_CUSTOMER_LIMIT_REACHED');
    // The same phone in a new guest session is the same customer.
    const sameAgain = client({ guestPhone: p });
    await cartWith(sameAgain, s);
    expect((await place(sameAgain, [group(s, coupon.code)])).body.code).toBe(
      'COUPON_CUSTOMER_LIMIT_REACHED',
    );
    expect((await couponRow(coupon.id)).usedCount).toBe(2);
  });

  it('first order only: refused once the customer has an order at the restaurant', async () => {
    const s = await shop();
    const coupon = await makeCoupon(s, { firstOrderOnly: true });
    const regular = await customer();
    await orderWith(s, regular);
    await cartWith(regular, s);
    const res = await place(regular, [group(s, coupon.code)]);
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('COUPON_NOT_ELIGIBLE');
    const newcomer = await customer();
    expect((await orderWith(s, newcomer, coupon.code)).coupon).toEqual({ code: coupon.code });
  });
});

// ---------- giving a use back (D17) ----------

describe('coupons · release when the order is not fulfilled', () => {
  it('rejected, cancelled by the customer and expired orders give the use back', async () => {
    const s = await shop();
    const coupon = await makeCoupon(s, { usageLimit: 1, perCustomerLimit: 1 });
    const c = await customer();

    const rejected = await orderWith(s, c, coupon.code);
    expect((await couponRow(coupon.id)).usedCount).toBe(1);
    const rej = await s.api('post', `/${rejected.id}/reject`, 'manager', {
      reason: 'too_busy',
      version: 1,
    });
    expect(rej.status, JSON.stringify(rej.body)).toBe(200);
    expect((await couponRow(coupon.id)).usedCount).toBe(0);

    const cancelled = await orderWith(s, c, coupon.code);
    expect((await c.call('post', `/orders/${cancelled.id}/cancel`, {})).status).toBe(200);
    expect((await couponRow(coupon.id)).usedCount).toBe(0);

    const waiting = await orderWith(s, c, coupon.code);
    await runOrderLifecycle(infra.deps.db, new Date(Date.now() + 9 * 60_000));
    expect((await orderRow(waiting.id)).status).toBe('expired');
    expect((await couponRow(coupon.id)).usedCount).toBe(0);
    // Running the sweep again changes nothing.
    await runOrderLifecycle(infra.deps.db, new Date(Date.now() + 10 * 60_000));
    expect((await couponRow(coupon.id)).usedCount).toBe(0);

    const rows = await redemptionsOf(coupon.id);
    expect(rows).toHaveLength(3);
    expect(rows.every((r) => r.releasedAt !== null)).toBe(true);
    // The orders keep their discount for the record.
    for (const id of [rejected.id, cancelled.id, waiting.id]) {
      expect((await orderRow(id)).discountOre).toBe(2000);
    }
    // And the code works again.
    await orderWith(s, c, coupon.code);
    expect((await couponRow(coupon.id)).usedCount).toBe(1);
  });

  it('a completed order keeps its use; reports and statements show the discount', async () => {
    const s = await shop();
    const coupon = await makeCoupon(s);
    const o = await orderWith(s, await customer(), coupon.code);
    expect(
      (await s.api('post', `/${o.id}/accept`, 'kitchen', { prepMinutes: 10, version: 1 })).status,
    ).toBe(200);
    await fx.markReady(s, o.id);
    const paid = await s.api('post', `/${o.id}/mark-paid`, 'cashier', {
      method: 'cash',
      amountOre: 8000,
    });
    expect(paid.status, JSON.stringify(paid.body)).toBe(200);
    const { version } = await orderRow(o.id);
    expect(
      (await s.api('post', `/${o.id}/status`, 'cashier', { to: 'picked_up', version })).status,
    ).toBe(200);
    expect((await orderRow(o.id)).status).toBe('completed');
    expect((await couponRow(coupon.id)).usedCount).toBe(1);

    const summary = await request(app)
      .get(`/api/v1/merchant/restaurants/${s.id}/reports/summary`)
      .set('Authorization', s.staff.owner.bearer);
    expect(summary.status, JSON.stringify(summary.body)).toBe(200);
    expect(summary.body).toMatchObject({
      grossOre: 8000,
      itemsOre: 10000,
      discountsOre: 2000,
      commissionOre: 0,
    });
    expect(summary.body.vat).toEqual([{ rateBp: 2500, grossOre: 8000, vatOre: 1600 }]);
  });
});

// ---------- online payment ----------

describe('coupons · online payment', () => {
  async function onlineShop() {
    await infra.deps.db
      .insert(appSettings)
      .values({ key: ONLINE_ENABLED_SETTING, value: 1 })
      .onConflictDoUpdate({ target: appSettings.key, set: { value: 1 } });
    clearSettingsCache();
    const s = await shop();
    await infra.deps.db.insert(paymentAccounts).values({
      restaurantId: s.id,
      provider: 'default',
      accountId: `acct_${s.id}`,
      status: 'enabled',
      chargesEnabled: true,
      payoutsEnabled: true,
    });
    return s;
  }

  it('the charge is the discounted total; an unpaid order gives the use back', async () => {
    const s = await onlineShop();
    const coupon = await makeCoupon(s);
    const c = await customer();
    await cartWith(c, s);
    const res = await place(c, [group(s, coupon.code, 'pickup', 'online_card')]);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const orderId = res.body.orders[0].id as string;
    expect((await paymentOf(orderId)).amountDueOre).toBe(8000);

    const sessionId = res.body.paymentSession.sessionId as string;
    infra.deps.paymentsSandbox.settle(sessionId);
    const raw = JSON.stringify({
      id: `evt_${uuidv7()}`,
      type: 'session.completed',
      occurredAt: new Date().toISOString(),
      data: { sessionId },
    });
    const hook = await request(app)
      .post('/api/v1/webhooks/payments/default')
      .set('Content-Type', 'application/json')
      .set(PAYMENT_SANDBOX_SIGNATURE_HEADER, signSandboxPayload(TEST_PAYMENTS_SECRET, raw))
      .send(raw);
    expect(hook.status, JSON.stringify(hook.body)).toBe(200);
    const payment = await paymentOf(orderId);
    expect(payment).toMatchObject({ status: 'paid', amountPaidOre: 8000 });
    const [tx] = await infra.deps.db
      .select()
      .from(paymentTransactions)
      .where(eq(paymentTransactions.paymentId, payment.id));
    expect(tx).toMatchObject({ type: 'online_payment', amountOre: 8000 });

    // Another order with the code, never paid: expired, use given back.
    const unpaid = await customer();
    await cartWith(unpaid, s);
    const second = await place(unpaid, [group(s, coupon.code, 'pickup', 'online_card')]);
    expect(second.status, JSON.stringify(second.body)).toBe(201);
    expect((await couponRow(coupon.id)).usedCount).toBe(2);
    await runPaymentExpiry(infra.deps.db, infra.deps.payments, new Date(Date.now() + 33 * 60_000));
    expect((await orderRow(second.body.orders[0].id)).status).toBe('payment_expired');
    expect((await couponRow(coupon.id)).usedCount).toBe(1);
    const released = await infra.deps.db
      .select()
      .from(couponRedemptions)
      .where(
        and(
          eq(couponRedemptions.couponId, coupon.id),
          inArray(couponRedemptions.restaurantOrderId, [second.body.orders[0].id]),
        ),
      );
    expect(released[0]!.releasedAt).not.toBeNull();
  });
});

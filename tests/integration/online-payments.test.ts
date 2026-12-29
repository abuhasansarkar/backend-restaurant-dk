import { and, eq } from 'drizzle-orm';
import type { Express } from 'express';
import request from 'supertest';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ONLINE_ENABLED_SETTING, ONLINE_PAYMENT_EVENTS } from '../../src/config/online-payments.js';
import { handlePaymentEvent } from '../../src/jobs/handlers/payment-events.handler.js';
import {
  PAYMENT_SANDBOX_SIGNATURE_HEADER,
  PaymentProviders,
} from '../../src/integrations/payments/payment-provider.js';
import { signSandboxPayload } from '../../src/integrations/pos/terminal-provider.js';
import { auditLogs } from '../../src/models/audit.js';
import { paymentTransactions, refunds } from '../../src/models/delivery.js';
import {
  paymentAccounts,
  paymentSessions,
  webhookEvents,
} from '../../src/models/online-payments.js';
import { orderItems, orderStatusHistory } from '../../src/models/orders.js';
import { appSettings, outbox } from '../../src/models/platform.js';
import { adminUsers } from '../../src/models/users.js';
import { createAccessService } from '../../src/services/access.service.js';
import { ORDER_EVENTS } from '../../src/services/checkout.service.js';
import {
  createMembershipService,
  type MembershipService,
} from '../../src/services/membership.service.js';
import {
  autoRefund,
  reconcilePayments,
  runPaymentExpiry,
} from '../../src/services/online-payment.service.js';
import { clearSettingsCache } from '../../src/services/settings.service.js';
import { createTokenService } from '../../src/services/token.service.js';
import { createOrderFixtures, type Client, type Shop } from '../helpers/order-fixtures.js';
import {
  startTestInfra,
  testConfig,
  TEST_PAYMENTS_SECRET,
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
type Role = 'owner' | 'manager' | 'cashier' | 'kitchen' | 'driver';

async function setOnline(on: boolean) {
  await infra.deps.db
    .insert(appSettings)
    .values({ key: ONLINE_ENABLED_SETTING, value: on ? 1 : 0 })
    .onConflictDoUpdate({ target: appSettings.key, set: { value: on ? 1 : 0 } });
  clearSettingsCache();
}

beforeEach(async () => {
  infra.deps.paymentsSandbox.failing = false;
  await setOnline(true);
});

const merchant = (
  s: Shop,
  method: 'get' | 'post',
  path: string,
  role: Role = 'owner',
  body?: object,
  headers: Record<string, string> = {},
) => {
  const url = `/api/v1/merchant/restaurants/${s.id}${path}`;
  let r = request(app)[method](url).set('Authorization', s.staff[role].bearer);
  for (const [k, v] of Object.entries(headers)) r = r.set(k, v);
  return body ? r.send(body) : r;
};

/** A shop whose payment account takes charges. */
async function onlineShop() {
  const s = await fx.shop();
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

let eventSeq = 0;
function webhook(
  type: string,
  data: Record<string, unknown>,
  opts: { secret?: string; id?: string } = {},
) {
  const raw = JSON.stringify({
    id: opts.id ?? `evt_${Date.now()}_${eventSeq++}`,
    type,
    occurredAt: new Date().toISOString(),
    data,
  });
  return request(app)
    .post('/api/v1/webhooks/payments/default')
    .set('Content-Type', 'application/json')
    .set(
      PAYMENT_SANDBOX_SIGNATURE_HEADER,
      signSandboxPayload(opts.secret ?? TEST_PAYMENTS_SECRET, raw),
    )
    .send(raw);
}

/** Places an online pickup order (100 kr dish) and returns the response body. */
async function placeOnline(
  s: Shop,
  c: Client,
  paymentMethod: 'online_card' | 'online_mobilepay' = 'online_card',
) {
  await c.call('get', '/cart');
  expect((await c.call('post', '/cart/items', { itemId: s.dish.id })).status).toBe(201);
  return c.call(
    'post',
    '/checkouts',
    { groups: [{ restaurantId: s.id, fulfilment: 'pickup', paymentMethod }] },
    { 'Idempotency-Key': `online-${uuidv7()}` },
  );
}

async function placedOnline(s: Shop, c?: Client) {
  const customer = c ?? (await fx.customer());
  const res = await placeOnline(s, customer);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const order = res.body.orders[0] as { id: string };
  return {
    c: customer,
    checkoutId: res.body.id as string,
    orderId: order.id,
    session: res.body.paymentSession as { sessionId: string; url: string | null; status: string },
  };
}

/** The customer paid on the hosted page and the provider says so. */
async function pay(sessionId: string) {
  infra.deps.paymentsSandbox.settle(sessionId);
  const res = await webhook('session.completed', { sessionId });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res;
}

const eventsOf = async (aggregateId: string, eventType: string) =>
  infra.deps.db
    .select()
    .from(outbox)
    .where(and(eq(outbox.aggregateId, aggregateId), eq(outbox.eventType, eventType)));

describe('online payments · availability', () => {
  it('off by default: only cash is offered and online orders are refused; cash is unchanged', async () => {
    const s = await onlineShop();
    await setOnline(false);
    const c = await fx.customer();
    await c.call('get', '/cart');
    await c.call('post', '/cart/items', { itemId: s.dish.id });
    const quote = await c.call('post', '/checkouts/quote', {
      groups: [{ restaurantId: s.id, fulfilment: 'pickup' }],
    });
    expect(quote.body.groups[0].paymentMethods).toEqual(['pay_at_pickup']);
    const res = await c.call(
      'post',
      '/checkouts',
      { groups: [{ restaurantId: s.id, fulfilment: 'pickup', paymentMethod: 'online_card' }] },
      { 'Idempotency-Key': `online-${uuidv7()}` },
    );
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'ONLINE_PAYMENT_UNAVAILABLE', restaurantId: s.id });

    const cash = await fx.placeOrder(s, c);
    expect(cash.status).toBe('placed');
    const placed = await c.call('get', `/checkouts/${cash.checkoutId}/payment-status`);
    expect(placed.body).toMatchObject({ status: 'not_required', session: null });
  });

  it('on: offered only where the account takes charges', async () => {
    const online = await onlineShop();
    const plain = await fx.shop();
    const c = await fx.customer();
    await c.call('get', '/cart');
    await c.call('post', '/cart/items', { itemId: online.dish.id });
    await c.call('post', '/cart/items', { itemId: plain.dish.id });
    const quote = await c.call('post', '/checkouts/quote', {
      groups: [
        { restaurantId: online.id, fulfilment: 'pickup' },
        { restaurantId: plain.id, fulfilment: 'pickup' },
      ],
    });
    const methods = Object.fromEntries(
      (quote.body.groups as { restaurant: { id: string }; paymentMethods: string[] }[]).map((g) => [
        g.restaurant.id,
        g.paymentMethods,
      ]),
    );
    expect(methods[online.id]).toEqual(['pay_at_pickup', 'online_card', 'online_mobilepay']);
    expect(methods[plain.id]).toEqual(['pay_at_pickup']);
  });
});

describe('online payments · restaurant account (owner)', () => {
  it('onboarding link creates the account; its state arrives by webhook', async () => {
    const s = await fx.shop();
    const before = await merchant(s, 'get', '/payment-account');
    expect(before.status).toBe(200);
    expect(before.body).toEqual({
      provider: 'default',
      live: false,
      account: null,
      platformEnabled: true,
      available: false,
    });
    expect((await merchant(s, 'get', '/payment-account', 'manager')).status).toBe(403);

    const link = await merchant(s, 'post', '/payment-account/onboarding-link');
    expect(link.status, JSON.stringify(link.body)).toBe(201);
    expect(link.body.url).toMatch(/^https:\/\/sandbox-payments\.invalid\/onboarding\//);
    expect(link.body.account).toMatchObject({ status: 'pending', chargesEnabled: false });
    const again = await merchant(s, 'post', '/payment-account/onboarding-link');
    expect(again.body.account.accountId).toBe(link.body.account.accountId);

    const hook = await webhook('account.updated', {
      accountId: link.body.account.accountId,
      status: 'enabled',
      chargesEnabled: true,
      payoutsEnabled: true,
    });
    expect(hook.body).toMatchObject({ duplicate: false, result: { chargesEnabled: true } });
    const after = await merchant(s, 'get', '/payment-account');
    expect(after.body).toMatchObject({
      available: true,
      account: { status: 'enabled', chargesEnabled: true },
    });
    const [audit] = await infra.deps.db
      .select()
      .from(auditLogs)
      .where(
        and(eq(auditLogs.action, 'payment_account.created'), eq(auditLogs.restaurantId, s.id)),
      );
    expect(audit).toBeTruthy();

    infra.deps.paymentsSandbox.failing = true;
    expect((await merchant(s, 'post', '/payment-account/onboarding-link')).status).toBe(502);
  });

  it('without a provider: no account, onboarding refused', async () => {
    const s = await fx.shop();
    const bare = infra.makeApp({}, { payments: new PaymentProviders() });
    const res = await request(bare)
      .post(`/api/v1/merchant/restaurants/${s.id}/payment-account/onboarding-link`)
      .set('Authorization', s.staff.owner.bearer);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('ONLINE_PAYMENT_UNAVAILABLE');
  });
});

describe('online payments · checkout and release', () => {
  it('hidden from the restaurant until the signed webhook says paid; then released once', async () => {
    const s = await onlineShop();
    const { c, checkoutId, orderId, session } = await placedOnline(s);
    expect(session).toMatchObject({ status: 'open', method: 'card' });
    expect(session.url).toMatch(/^https:\/\/sandbox-payments\.invalid\/checkout\//);

    const order = await fx.orderRow(orderId);
    expect(order).toMatchObject({ status: 'awaiting_payment', releasedAt: null });
    const payment = await fx.paymentOf(orderId);
    expect(payment).toMatchObject({
      status: 'pending',
      provider: 'default',
      method: 'online_card',
    });
    expect(payment.providerPaymentId).toMatch(/^sbx_py_/);
    expect(await eventsOf(orderId, ORDER_EVENTS.placed)).toHaveLength(0);
    expect(await eventsOf(checkoutId, ORDER_EVENTS.checkoutPlaced)).toHaveLength(0);

    // The restaurant cannot see or touch it.
    const list = await s.api('get', '?status=active');
    expect((list.body.items as { id: string }[]).map((o) => o.id)).not.toContain(orderId);
    expect((await s.api('get', `/${orderId}`)).status).toBe(404);
    expect(
      (await s.api('post', `/${orderId}/accept`, 'manager', { prepMinutes: 15, version: 1 }))
        .status,
    ).toBe(404);
    // Nor can the customer cancel it, or support (it expires by itself).
    expect(
      (await c.call('post', `/orders/${orderId}/cancel`, { reason: 'changed_mind' })).status,
    ).not.toBe(200);

    const waiting = await c.call('get', `/checkouts/${checkoutId}/payment-status`);
    expect(waiting.body).toMatchObject({
      status: 'awaiting_payment',
      session: { status: 'open' },
      orders: [{ orderId, orderStatus: 'awaiting_payment', paymentStatus: 'pending' }],
    });
    expect((await request(app).get(`/api/v1/checkouts/${checkoutId}/payment-status`)).status).toBe(
      401,
    );

    // A wrong signature changes nothing.
    const forged = await webhook(
      'session.completed',
      { sessionId: session.sessionId },
      { secret: 'not-the-secret-123' },
    );
    expect(forged.status).toBe(400);
    expect(forged.body.code).toBe('WEBHOOK_INVALID');
    expect((await fx.orderRow(orderId)).status).toBe('awaiting_payment');

    const id = `evt_paid_${orderId}`;
    infra.deps.paymentsSandbox.settle(session.sessionId);
    const paid = await webhook('session.completed', { sessionId: session.sessionId }, { id });
    expect(paid.body).toMatchObject({ duplicate: false, result: { checkoutId, released: 1 } });
    const replay = await webhook('session.completed', { sessionId: session.sessionId }, { id });
    expect(replay.body).toMatchObject({ duplicate: true });

    const released = await fx.orderRow(orderId);
    expect(released.status).toBe('placed');
    expect(released.releasedAt).not.toBeNull();
    expect(await fx.paymentOf(orderId)).toMatchObject({
      status: 'paid',
      amountPaidOre: released.totalOre,
      paidConfirmedBy: 'webhook',
      collectionMethod: 'prepaid',
    });
    expect(await eventsOf(orderId, ORDER_EVENTS.placed)).toHaveLength(1);
    expect(await eventsOf(checkoutId, ORDER_EVENTS.checkoutPlaced)).toHaveLength(1);
    const history = await infra.deps.db
      .select()
      .from(orderStatusHistory)
      .where(eq(orderStatusHistory.restaurantOrderId, orderId));
    expect(history.map((h) => [h.fromStatus, h.toStatus])).toEqual([
      [null, 'awaiting_payment'],
      ['awaiting_payment', 'placed'],
    ]);
    const [tx] = await infra.deps.db
      .select()
      .from(paymentTransactions)
      .where(eq(paymentTransactions.paymentId, (await fx.paymentOf(orderId)).id));
    expect(tx).toMatchObject({ type: 'online_payment', amountOre: released.totalOre });
    const [stored] = await infra.deps.db
      .select()
      .from(webhookEvents)
      .where(eq(webhookEvents.eventId, id));
    expect(stored!.type).toBe('session.completed');

    // Now an ordinary order for the restaurant.
    const visible = await s.api('get', '?status=active');
    expect((visible.body.items as { id: string }[]).map((o) => o.id)).toContain(orderId);
    expect(
      (
        await s.api('post', `/${orderId}/accept`, 'manager', {
          prepMinutes: 15,
          version: released.version,
        })
      ).status,
    ).toBe(200);
    const done = await c.call('get', `/checkouts/${checkoutId}/payment-status`);
    expect(done.body).toMatchObject({
      status: 'paid',
      session: { status: 'completed', url: null },
    });
  });

  it('opens separate restaurant sessions sequentially and confirms the checkout once', async () => {
    const adapter = infra.deps.paymentsSandbox;
    Object.defineProperty(adapter, 'separateSessions', { value: true, configurable: true });
    try {
      const shops = [await onlineShop(), await onlineShop()];
      const c = await fx.customer();
      await c.call('get', '/cart');
      for (const shop of shops) {
        expect((await c.call('post', '/cart/items', { itemId: shop.dish.id })).status).toBe(201);
      }
      const checkout = await c.call(
        'post',
        '/checkouts',
        {
          groups: shops.map(({ id }) => ({
            restaurantId: id,
            fulfilment: 'pickup',
            paymentMethod: 'online_card',
          })),
        },
        { 'Idempotency-Key': 'mixed-' + uuidv7() },
      );
      expect(checkout.status, JSON.stringify(checkout.body)).toBe(201);
      expect(checkout.body.orders).toHaveLength(2);

      const path = '/checkouts/' + checkout.body.id + '/payment-status';
      const first = checkout.body.paymentSession.sessionId;
      expect((await c.call('get', path)).body.session.sessionId).toBe(first);
      await pay(first);
      const next = (await c.call('get', path)).body;
      expect(next.status).toBe('awaiting_payment');
      expect(next.orders.map((o: { paymentStatus: string }) => o.paymentStatus).sort()).toEqual([
        'paid',
        'pending',
      ]);
      expect(next.session.sessionId).not.toBe(first);
      await pay(next.session.sessionId);
      expect((await c.call('get', path)).body.status).toBe('paid');
      expect(await eventsOf(checkout.body.id, ORDER_EVENTS.checkoutPlaced)).toHaveLength(1);
    } finally {
      Reflect.deleteProperty(adapter, 'separateSessions');
    }
  });

  it('releases only the paid restaurant after a mixed two-restaurant checkout', async () => {
    const shops = [await onlineShop(), await onlineShop()];
    const c = await fx.customer();
    await c.call('get', '/cart');
    for (const shop of shops) {
      expect((await c.call('post', '/cart/items', { itemId: shop.dish.id })).status).toBe(201);
    }
    const checkout = await c.call(
      'post',
      '/checkouts',
      {
        groups: shops.map(({ id }) => ({
          restaurantId: id,
          fulfilment: 'pickup',
          paymentMethod: 'online_card',
        })),
      },
      { 'Idempotency-Key': 'mixed-' + uuidv7() },
    );
    expect(checkout.status, JSON.stringify(checkout.body)).toBe(201);
    expect(checkout.body.orders).toHaveLength(2);
    const [first, second] = checkout.body.orders as [{ id: string }, { id: string }];
    const paid = await fx.paymentOf(first.id);
    const declined = await fx.paymentOf(second.id);
    expect(paid.paymentSessionId).toBeTruthy();
    expect(declined.paymentSessionId).toBe(paid.paymentSessionId);
    expect(declined.providerPaymentId).not.toBe(paid.providerPaymentId);
    const success = { paymentId: paid.providerPaymentId, amountOre: paid.amountDueOre };
    expect((await webhook('payment.succeeded', success)).status).toBe(200);
    expect((await fx.orderRow(second.id)).status).toBe('awaiting_payment');
    expect(
      (
        await webhook('payment.failed', {
          paymentId: declined.providerPaymentId,
          reason: 'card_declined',
        })
      ).status,
    ).toBe(200);
    expect((await webhook('payment.succeeded', success)).status).toBe(200);
    expect(await eventsOf(first.id, ORDER_EVENTS.placed)).toHaveLength(1);
    expect(await eventsOf(second.id, ORDER_EVENTS.placed)).toHaveLength(0);
    expect((await fx.paymentOf(first.id)).status).toBe('paid');
    expect((await fx.paymentOf(second.id)).status).toBe('failed');
    const status = await c.call('get', '/checkouts/' + checkout.body.id + '/payment-status');
    expect(status.body.status).toBe('partially_paid');
  });

  it('a charge with another amount is flagged and not released', async () => {
    const s = await onlineShop();
    const { orderId } = await placedOnline(s);
    const p = await fx.paymentOf(orderId);
    const res = await webhook('payment.succeeded', {
      paymentId: p.providerPaymentId,
      amountOre: 1,
    });
    expect(res.body.result).toMatchObject({ outcome: 'amount_mismatch' });
    expect(await fx.paymentOf(orderId)).toMatchObject({ status: 'pending', needsReview: true });
    expect((await fx.orderRow(orderId)).status).toBe('awaiting_payment');
  });

  it('a failed charge closes the order; money landing afterwards is refunded', async () => {
    const s = await onlineShop();
    const { orderId, checkoutId, c } = await placedOnline(s);
    const p = await fx.paymentOf(orderId);
    const failed = await webhook('payment.failed', {
      paymentId: p.providerPaymentId,
      reason: 'card_declined',
    });
    expect(failed.body.result).toMatchObject({ outcome: 'failed' });
    expect(await fx.orderRow(orderId)).toMatchObject({
      status: 'payment_expired',
      cancelReason: 'payment_failed',
    });
    expect((await fx.orderRow(orderId)).closedAt).not.toBeNull();
    expect((await fx.paymentOf(orderId)).status).toBe('failed');
    expect(await eventsOf(orderId, ONLINE_PAYMENT_EVENTS.failed)).toHaveLength(1);
    const status = await c.call('get', `/checkouts/${checkoutId}/payment-status`);
    expect(status.body.status).toBe('failed');

    const late = await webhook('payment.succeeded', {
      paymentId: p.providerPaymentId,
      amountOre: p.amountDueOre,
    });
    expect(late.body.result).toMatchObject({ outcome: 'late' });
    expect((await fx.orderRow(orderId)).status).toBe('payment_expired');
    const [event] = await eventsOf(p.id, ONLINE_PAYMENT_EVENTS.latePaid);
    expect(event).toBeTruthy();
    await handlePaymentEvent(
      {
        outboxId: 1,
        eventType: event!.eventType,
        aggregate: 'payment',
        aggregateId: p.id,
        payload: event!.payload,
        occurredAt: new Date().toISOString(),
      } as never,
      { db: infra.deps.db, payments: infra.deps.payments },
    );
    expect(await fx.paymentOf(orderId)).toMatchObject({
      status: 'refunded',
      amountRefundedOre: p.amountDueOre,
    });
  });

  it('unpaid after the window: expired by the sweep, session closed', async () => {
    const s = await onlineShop();
    const { orderId, session } = await placedOnline(s);
    const early = await runPaymentExpiry(
      infra.deps.db,
      infra.deps.payments,
      new Date(Date.now() + 20 * 60_000),
    );
    expect((await fx.orderRow(orderId)).status).toBe('awaiting_payment');
    expect(early.expired).toBe(0);
    await runPaymentExpiry(infra.deps.db, infra.deps.payments, new Date(Date.now() + 33 * 60_000));
    expect(await fx.orderRow(orderId)).toMatchObject({
      status: 'payment_expired',
      cancelReason: 'payment_timeout',
    });
    expect((await fx.paymentOf(orderId)).status).toBe('cancelled');
    const [row] = await infra.deps.db
      .select()
      .from(paymentSessions)
      .where(eq(paymentSessions.providerSessionId, session.sessionId));
    expect(row!.status).toBe('expired');
  });

  it('the provider was down at checkout: payment-status opens the page later', async () => {
    const s = await onlineShop();
    const c = await fx.customer();
    infra.deps.paymentsSandbox.failing = true;
    const res = await placeOnline(s, c, 'online_mobilepay');
    expect(res.status).toBe(201);
    expect(res.body.paymentSession).toBeNull();
    expect(res.body.orders[0].status).toBe('awaiting_payment');
    infra.deps.paymentsSandbox.failing = false;
    const status = await c.call('get', `/checkouts/${res.body.id}/payment-status`);
    expect(status.body).toMatchObject({
      status: 'awaiting_payment',
      session: { status: 'open', method: 'mobilepay' },
    });
    expect(status.body.session.url).toBeTruthy();
  });

  it('cash limits do not count online orders', async () => {
    const s = await onlineShop();
    const c = await fx.customer();
    // More unpaid online checkouts than the cash limit (2) allows.
    for (let i = 0; i < 3; i++) await placedOnline(s, c);
    const cash = await fx.placeOrder(s, c);
    expect(cash.status).toBe('placed');
  });
});

describe('online payments · refunds', () => {
  async function paidOrder(s: Shop) {
    const placed = await placedOnline(s);
    await pay(placed.session.sessionId);
    return placed;
  }

  it('the restaurant refunds through the provider; never more than paid', async () => {
    const s = await onlineShop();
    const { orderId } = await paidOrder(s);
    const refund = (amountOre: number, role: Role = 'manager') =>
      merchant(
        s,
        'post',
        `/orders/${orderId}/refunds`,
        role,
        { amountOre, reason: 'Kold pizza' },
        { 'Idempotency-Key': `refund-${uuidv7()}` },
      );

    const first = await refund(3000);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body.refund).toMatchObject({ amountOre: 3000, handled: 'provider' });
    expect(await fx.paymentOf(orderId)).toMatchObject({
      status: 'partially_refunded',
      amountRefundedOre: 3000,
    });
    const [row] = await infra.deps.db
      .select()
      .from(refunds)
      .where(eq(refunds.id, first.body.refund.id));
    expect(row!.providerRefundId).toMatch(/^sbx_re_/);
    expect(infra.deps.paymentsSandbox.refunds.has(row!.providerRefundId!)).toBe(true);
    expect((await refund(1000, 'cashier')).status).toBe(403);
    const tooMuch = await refund(999_999);
    expect(tooMuch.status).toBe(409);
    expect(tooMuch.body.code).toBe('REFUND_EXCEEDS_PAID');

    // The provider's own event for the same refund is recognised.
    const p = await fx.paymentOf(orderId);
    const known = await webhook('refund.succeeded', {
      paymentId: p.providerPaymentId,
      refundId: row!.providerRefundId,
      amountOre: 3000,
    });
    expect(known.body.result).toMatchObject({ outcome: 'known' });
    // A refund made in the provider's dashboard is recorded.
    const dash = await webhook('refund.succeeded', {
      paymentId: p.providerPaymentId,
      refundId: 'sbx_re_dashboard_1',
      amountOre: 2000,
    });
    expect(dash.body.result).toMatchObject({ outcome: 'recorded' });
    expect((await fx.paymentOf(orderId)).amountRefundedOre).toBe(5000);

    // Provider down: 502 and nothing recorded.
    infra.deps.paymentsSandbox.failing = true;
    const down = await refund(1000);
    expect(down.status).toBe(502);
    expect(down.body.code).toBe('PAYMENT_PROVIDER_ERROR');
    expect((await fx.paymentOf(orderId)).amountRefundedOre).toBe(5000);
  });

  it('a rejected online order is refunded automatically, once', async () => {
    const s = await onlineShop();
    const { orderId } = await paidOrder(s);
    const { version } = await fx.orderRow(orderId);
    const rejected = await s.api('post', `/${orderId}/reject`, 'manager', {
      reason: 'too_busy',
      version,
    });
    expect(rejected.status, JSON.stringify(rejected.body)).toBe(200);
    const event = {
      outboxId: 1,
      eventType: ORDER_EVENTS.updated,
      aggregate: 'restaurant_order',
      aggregateId: orderId,
      payload: { orderId, status: 'rejected' },
      occurredAt: new Date().toISOString(),
    } as never;
    await handlePaymentEvent(event, { db: infra.deps.db, payments: infra.deps.payments });
    const p = await fx.paymentOf(orderId);
    expect(p).toMatchObject({ status: 'refunded', amountRefundedOre: p.amountPaidOre });
    await handlePaymentEvent(event, { db: infra.deps.db, payments: infra.deps.payments });
    expect(
      await infra.deps.db.select().from(refunds).where(eq(refunds.paymentId, p.id)),
    ).toHaveLength(1);
    expect(await autoRefund(infra.deps.db, infra.deps.payments, orderId)).toBeNull();
  });

  it('support refunds online orders only, with a reason', async () => {
    const s = await onlineShop();
    const { orderId } = await paidOrder(s);
    const admin = await fx.user('support');
    await infra.deps.db
      .insert(adminUsers)
      .values({ userId: admin.id, role: 'support', totpSecretEnc: 'test' });
    const bearer = await fx.bearerFor(admin.id, 'support');
    const call = (id: string, body: object) =>
      request(app)
        .post(`/api/v1/admin/orders/${id}/refunds`)
        .set('Authorization', bearer)
        .send(body);

    expect((await call(orderId, { amountOre: 1000, reason: 'short' })).status).toBe(400);
    const ok = await call(orderId, { amountOre: 1000, reason: 'Customer complaint #123' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.refund).toMatchObject({
      amountOre: 1000,
      handled: 'provider',
      recordedBy: admin.id,
    });

    const cash = await fx.placeOrder(s, await fx.customer());
    const refused = await call(cash.id, { amountOre: 1000, reason: 'Customer complaint #124' });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('PAYMENT_NOT_ONLINE');
  });

  it('a chargeback flags the payment and is audited', async () => {
    const s = await onlineShop();
    const { orderId } = await paidOrder(s);
    const p = await fx.paymentOf(orderId);
    const res = await webhook('chargeback.created', {
      paymentId: p.providerPaymentId,
      amountOre: p.amountPaidOre,
      reason: 'fraudulent',
    });
    expect(res.body.result).toMatchObject({ outcome: 'needs_review' });
    expect((await fx.paymentOf(orderId)).needsReview).toBe(true);
    expect(await eventsOf(p.id, ONLINE_PAYMENT_EVENTS.chargeback)).toHaveLength(1);
  });

  it('unknown events, charges and bodies', async () => {
    expect(
      (await webhook('payment.succeeded', { paymentId: 'sbx_py_nope', amountOre: 100 })).body
        .result,
    ).toEqual({ ignored: 'unknown_payment' });
    expect((await webhook('payment.teleported', { paymentId: 'x' })).status).toBe(400);
    const nobody = await request(app)
      .post('/api/v1/webhooks/payments/nets')
      .set('Content-Type', 'application/json')
      .send('{}');
    expect(nobody.status).toBe(404);
  });
});

describe('online payments · nightly reconciliation', () => {
  it('flags charges the provider and we see differently', async () => {
    const s = await onlineShop();
    // Paid at the provider, but the webhook never came.
    const missed = await placedOnline(s);
    infra.deps.paymentsSandbox.settle(missed.session.sessionId);
    // Paid both sides.
    const fine = await placedOnline(s);
    await pay(fine.session.sessionId);

    const r = await reconcilePayments(
      infra.deps.db,
      infra.deps.payments,
      new Date(Date.now() + 2 * 3600_000),
    );
    const missedPayment = await fx.paymentOf(missed.orderId);
    const finePayment = await fx.paymentOf(fine.orderId);
    expect(r.mismatches).toContainEqual(
      expect.objectContaining({ paymentId: missedPayment.id, kind: 'paid_at_provider_only' }),
    );
    expect(r.mismatches.map((m) => m.paymentId)).not.toContain(finePayment.id);
    expect(missedPayment.needsReview).toBe(true);
    expect(finePayment.needsReview).toBe(false);
  });
});

describe('online payments · items the restaurant could not deliver (F34)', () => {
  /** Runs the order's change events as the worker does; every one twice (a retried job). */
  async function runChanges(orderId: string) {
    for (const e of await eventsOf(orderId, ORDER_EVENTS.changed)) {
      const data = {
        outboxId: e.id,
        aggregate: e.aggregate,
        aggregateId: e.aggregateId,
        eventType: e.eventType,
        payload: e.payload,
        occurredAt: e.createdAt.toISOString(),
      };
      const deps = { db: infra.deps.db, payments: infra.deps.payments };
      await handlePaymentEvent(data, deps);
      await handlePaymentEvent(data, deps);
    }
  }
  const change = async (s: Shop, orderId: string, qty: number) => {
    const { version } = await fx.orderRow(orderId);
    const [line] = await infra.deps.db
      .select()
      .from(orderItems)
      .where(eq(orderItems.restaurantOrderId, orderId));
    return s.api('post', `/${orderId}/changes`, 'manager', {
      version,
      items: [{ orderItemId: line!.id, qty }],
    });
  };

  it('gives the difference back once per change; the paid total stays; a cancel refunds the rest', async () => {
    const s = await onlineShop();
    const c = await fx.customer();
    await c.call('get', '/cart');
    await c.call('post', '/cart/items', { itemId: s.dish.id, qty: 3 });
    const placed = await c.call(
      'post',
      '/checkouts',
      { groups: [{ restaurantId: s.id, fulfilment: 'pickup', paymentMethod: 'online_card' }] },
      { 'Idempotency-Key': `online-${uuidv7()}` },
    );
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    const orderId = placed.body.orders[0].id as string;
    // Not paid yet: the restaurant does not have the order.
    expect((await change(s, orderId, 2)).status).toBe(404);
    await pay(placed.body.paymentSession.sessionId as string);

    // Two changes before the worker has refunded anything.
    expect((await change(s, orderId, 2)).status).toBe(200);
    expect((await change(s, orderId, 1)).status).toBe(200);
    await runChanges(orderId);
    await runChanges(orderId);
    expect(await fx.orderRow(orderId)).toMatchObject({ totalOre: 30000 });
    expect(await fx.paymentOf(orderId)).toMatchObject({
      status: 'partially_refunded',
      amountPaidOre: 30000,
      amountRefundedOre: 20000,
    });
    const given = await infra.deps.db
      .select()
      .from(refunds)
      .where(eq(refunds.restaurantOrderId, orderId));
    expect(given.map((r) => r.amountOre)).toEqual([10000, 10000]);
    const mine = await c.call('get', `/checkouts/${placed.body.id}`);
    expect(
      (mine.body.orders[0].changes as { refundOre: number; refundedAt: string | null }[]).every(
        (x) => x.refundOre === 10000,
      ),
    ).toBe(true);

    // Then the restaurant gives up: only what is left goes back.
    const row = await fx.orderRow(orderId);
    const cancel = await s.api('post', `/${orderId}/reject`, 'manager', {
      reason: 'item_unavailable',
      version: row.version,
    });
    expect(cancel.status, JSON.stringify(cancel.body)).toBe(200);
    await autoRefund(infra.deps.db, infra.deps.payments, orderId);
    await autoRefund(infra.deps.db, infra.deps.payments, orderId);
    expect(await fx.paymentOf(orderId)).toMatchObject({
      status: 'refunded',
      amountRefundedOre: 30000,
    });
  });
});

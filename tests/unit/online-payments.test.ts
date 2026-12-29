import { describe, expect, it } from 'vitest';
import { mobilePayName } from '../../src/config/online-payments.js';
import { SETTINGS } from '../../src/config/settings.js';
import {
  PAYMENT_SANDBOX_SIGNATURE_HEADER,
  PaymentProviderError,
  PaymentProviders,
  SandboxPaymentProvider,
} from '../../src/integrations/payments/payment-provider.js';
import { signSandboxPayload } from '../../src/integrations/pos/terminal-provider.js';
import {
  HIDDEN_ORDER_STATUSES,
  isOnlineMethod,
  OPEN_ORDER_STATUSES,
} from '../../src/models/orders.js';
import { MERCHANT_ROUTES } from '../../src/routes/merchant/merchant-route-table.js';
import { allowedTransition, TERMINAL_STATUSES } from '../../src/services/order-state.js';
import {
  adminRefundBody,
  paymentWebhookParams,
} from '../../src/validators/online-payment.validators.js';
import { methodLabel } from '../../src/views/payment.view.js';
import { paymentSessionView } from '../../src/views/online-payment.view.js';

const SECRET = 'unit-test-payments-secret';
const NOW = new Date('2026-12-07T12:00:00.000Z');

function signed(body: unknown, opts: { secret?: string; at?: Date } = {}) {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  return [
    Buffer.from(raw),
    {
      [PAYMENT_SANDBOX_SIGNATURE_HEADER]: signSandboxPayload(
        opts.secret ?? SECRET,
        raw,
        opts.at ?? NOW,
      ),
    },
  ] as const;
}

const event = (type: string, data: Record<string, unknown>, id = 'evt_1') => ({
  id,
  type,
  occurredAt: '2026-12-07T11:59:00.000Z',
  data,
});

describe('sandbox payment provider · webhooks', () => {
  const provider = new SandboxPaymentProvider('default', SECRET, { now: () => NOW });

  it('reads every event type it knows', () => {
    const at = new Date('2026-12-07T11:59:00.000Z');
    expect(
      provider.verifyWebhook(...signed(event('session.completed', { sessionId: 'sbx_cs_1' }))),
    ).toEqual({ id: 'evt_1', occurredAt: at, type: 'session.completed', sessionId: 'sbx_cs_1' });
    expect(
      provider.verifyWebhook(
        ...signed(event('payment.succeeded', { paymentId: 'sbx_py_1', amountOre: 12900 })),
      ),
    ).toMatchObject({ type: 'payment.succeeded', providerPaymentId: 'sbx_py_1', amountOre: 12900 });
    expect(
      provider.verifyWebhook(...signed(event('payment.failed', { paymentId: 'sbx_py_1' }))),
    ).toMatchObject({ type: 'payment.failed', reason: null });
    expect(
      provider.verifyWebhook(
        ...signed(
          event('refund.succeeded', {
            paymentId: 'sbx_py_1',
            refundId: 'sbx_re_1',
            amountOre: 500,
          }),
        ),
      ),
    ).toMatchObject({ type: 'refund.succeeded', providerRefundId: 'sbx_re_1' });
    expect(
      provider.verifyWebhook(
        ...signed(
          event('account.updated', {
            accountId: 'sbx_acct_1',
            status: 'enabled',
            chargesEnabled: true,
            payoutsEnabled: 'yes',
          }),
        ),
      ),
    ).toMatchObject({
      type: 'account.updated',
      account: { accountId: 'sbx_acct_1', chargesEnabled: true, payoutsEnabled: false },
    });
    expect(
      provider.verifyWebhook(
        ...signed(event('chargeback.created', { paymentId: 'sbx_py_1', amountOre: 100 })),
      ),
    ).toMatchObject({ type: 'chargeback.created', amountOre: 100 });
  });

  it('refuses a wrong secret, a changed body, an old timestamp and unreadable events', () => {
    const body = event('session.completed', { sessionId: 'sbx_cs_1' });
    expect(provider.verifyWebhook(...signed(body, { secret: 'another-secret-xyz' }))).toBeNull();
    const [, headers] = signed(body);
    expect(
      provider.verifyWebhook(Buffer.from(JSON.stringify({ ...body, id: 'evt_2' })), headers),
    ).toBeNull();
    expect(
      provider.verifyWebhook(...signed(body, { at: new Date(NOW.getTime() - 301_000) })),
    ).toBeNull();
    expect(provider.verifyWebhook(Buffer.from(JSON.stringify(body)), {})).toBeNull();
    for (const bad of [
      event('payment.teleported', { paymentId: 'x' }),
      event('payment.succeeded', { paymentId: 'x', amountOre: -1 }),
      event('payment.succeeded', { paymentId: 'x', amountOre: 1.5 }),
      event('payment.succeeded', { amountOre: 100 }),
      event('refund.succeeded', { paymentId: 'x', refundId: 'r', amountOre: 0 }),
      event('account.updated', { accountId: 'a', status: 'happy' }),
      { ...event('session.completed', { sessionId: 's' }), occurredAt: 'yesterday' },
      { ...event('session.completed', { sessionId: 's' }), id: '' },
      'not json',
    ]) {
      expect(provider.verifyWebhook(...signed(bad))).toBeNull();
    }
  });
});

describe('sandbox payment provider · sessions and refunds', () => {
  it('one charge per restaurant order; refunds are idempotent and capped', async () => {
    const p = new SandboxPaymentProvider('default', SECRET, { ledger: true });
    const s = await p.createSession({
      reference: 'checkout-1',
      method: 'card',
      returnUrl: 'http://localhost:3000/orders/checkout-1',
      expiresAt: new Date(Date.now() + 30 * 60_000),
      charges: [
        { reference: 'pay-a', accountId: 'acct_a', amountOre: 10000, description: 'A' },
        { reference: 'pay-b', accountId: 'acct_b', amountOre: 5000, description: 'B' },
      ],
    });
    expect(s.charges.map((c) => c.reference)).toEqual(['pay-a', 'pay-b']);
    expect(s.url).toContain(s.sessionId);
    p.settle(s.sessionId);
    const a = s.charges[0]!.providerPaymentId;
    const once = await p.refund({
      providerPaymentId: a,
      accountId: 'acct_a',
      amountOre: 4000,
      idempotencyKey: 'k1',
    });
    const twice = await p.refund({
      providerPaymentId: a,
      accountId: 'acct_a',
      amountOre: 4000,
      idempotencyKey: 'k1',
    });
    expect(twice).toEqual(once);
    expect(p.charges.get(a)!.amountRefundedOre).toBe(4000);
    await expect(
      p.refund({
        providerPaymentId: a,
        accountId: 'acct_a',
        amountOre: 7000,
        idempotencyKey: 'k2',
      }),
    ).rejects.toBeInstanceOf(PaymentProviderError);
    const list = await p.listCharges!({ from: new Date(0), to: new Date(Date.now() + 1000) });
    expect(list.map((c) => [c.amountOre, c.status])).toEqual([
      [10000, 'succeeded'],
      [5000, 'succeeded'],
    ]);
  });

  it('down: every call fails; without a ledger it cannot reconcile', async () => {
    const p = new SandboxPaymentProvider('default', SECRET);
    expect(p.listCharges).toBeUndefined();
    p.failing = true;
    await expect(
      p.createOnboardingLink({ restaurantId: 'r', accountId: null, returnUrl: 'x' }),
    ).rejects.toBeInstanceOf(PaymentProviderError);
  });

  it('the registry: the first provider takes new checkouts', () => {
    const a = new SandboxPaymentProvider('default', SECRET);
    expect(new PaymentProviders([a]).primary).toBe(a);
    expect(new PaymentProviders().primary).toBeUndefined();
    expect(new PaymentProviders([a]).get('stripe')).toBeUndefined();
  });
});

describe('online payments · rules', () => {
  it('online orders are hidden from restaurants and never count as open cash orders', () => {
    for (const s of HIDDEN_ORDER_STATUSES) {
      expect(OPEN_ORDER_STATUSES as readonly string[]).not.toContain(s);
    }
    expect(TERMINAL_STATUSES).toContain('payment_expired');
    expect(
      allowedTransition('awaiting_payment', 'cancelled_by_admin', 'admin', 'pickup'),
    ).toBeNull();
    expect(
      allowedTransition('awaiting_payment', 'cancelled_by_customer', 'customer', 'pickup'),
    ).toBeNull();
    expect(isOnlineMethod('online_card')).toBe(true);
    expect(isOnlineMethod('pay_at_pickup')).toBe(false);
  });

  it('switched off by default (platform setting 0/1)', () => {
    expect(SETTINGS['payments.online_enabled']).toMatchObject({ default: 0, min: 0, max: 1 });
  });

  it('MobilePay is called Vipps from 12 January 2027 (Copenhagen time)', () => {
    expect(mobilePayName(new Date('2027-01-11T22:59:00Z'))).toBe('MobilePay');
    expect(mobilePayName(new Date('2027-01-11T23:00:00Z'))).toBe('Vipps');
    expect(methodLabel('da', 'online_mobilepay', new Date('2027-02-01T12:00:00Z'))).toBe(
      'Online Vipps',
    );
    expect(methodLabel('da', 'online_mobilepay', NOW)).toBe('Online MobilePay');
    expect(methodLabel('da', 'online_card', NOW)).toBe('Online kort');
  });

  it('a session shows its page only while open', () => {
    const base = {
      id: 'x',
      checkoutId: 'c',
      provider: 'default',
      providerSessionId: 'sbx_cs_1',
      method: 'card' as const,
      url: 'https://sandbox-payments.invalid/checkout/sbx_cs_1',
      confirmedAt: null,
      createdAt: NOW,
      updatedAt: NOW,
    };
    const later = new Date(NOW.getTime() + 60_000);
    expect(paymentSessionView({ ...base, status: 'open', expiresAt: later }, NOW)).toMatchObject({
      status: 'open',
      url: base.url,
    });
    expect(paymentSessionView({ ...base, status: 'open', expiresAt: NOW }, later)).toMatchObject({
      status: 'expired',
      url: null,
    });
    expect(
      paymentSessionView({ ...base, status: 'completed', expiresAt: later }, NOW)?.url,
    ).toBeNull();
    expect(paymentSessionView(null)).toBeNull();
  });

  it('validators: admin refunds need a real reason; provider names are slugs', () => {
    expect(
      adminRefundBody.safeParse({ amountOre: 100, reason: 'Customer complaint' }).success,
    ).toBe(true);
    expect(adminRefundBody.safeParse({ amountOre: 100, reason: 'short' }).success).toBe(false);
    expect(adminRefundBody.safeParse({ amountOre: 0, reason: 'Customer complaint' }).success).toBe(
      false,
    );
    expect(paymentWebhookParams.safeParse({ provider: 'default' }).success).toBe(true);
    expect(paymentWebhookParams.safeParse({ provider: '../x' }).success).toBe(false);
  });

  it('the payment account is the owner’s', () => {
    const rows = MERCHANT_ROUTES.filter((r) => r.id.startsWith('paymentAccount.'));
    expect(rows.map((r) => [r.id, r.method, r.permission])).toEqual([
      ['paymentAccount.get', 'get', 'payment.account.manage'],
      ['paymentAccount.onboardingLink', 'post', 'payment.account.manage'],
    ]);
  });
});

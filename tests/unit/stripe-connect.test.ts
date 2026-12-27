import Stripe from 'stripe';
import { describe, expect, it, vi } from 'vitest';
import { StripeConnectProvider } from '../../src/integrations/payments/stripe-connect.js';

const secret = 'whsec_local_test_only';
const input = {
  reference: 'checkout1',
  method: 'mobilepay' as const,
  expiresAt: new Date(Date.now() + 1800000),
  returnUrl: 'https://shop.test/orders/1?payment=return',
  charges: [
    { accountId: 'acct_one', reference: 'payment1', amountOre: 12050, description: 'Dinner' },
  ],
};
function fixture() {
  const stripe = new Stripe('sk_test_no_network');
  const provider = new StripeConnectProvider(stripe, secret);
  const session = {
    id: 'cs_test_one',
    url: 'https://checkout.stripe.com/test',
    status: 'open',
    livemode: false,
    mode: 'payment',
    currency: 'dkk',
    amount_total: 12050,
    metadata: { restaurantPayment: 'payment1' },
    payment_status: 'paid',
    payment_intent: 'pi_one',
  };
  function signed(overrides: object = {}, data: object = session) {
    const payload = JSON.stringify({
      id: 'evt_demo',
      created: 1700000000,
      type: 'checkout.session.completed',
      account: 'acct_one',
      livemode: false,
      data: { object: data },
      ...overrides,
    });
    const header = stripe.webhooks.generateTestHeaderString({ payload, secret });
    return provider.verifyWebhook(Buffer.from(payload), { 'stripe-signature': header });
  }
  return { stripe, provider, session, signed };
}
describe('Stripe Connect test mode', () => {
  it('scopes DKK Checkout to the restaurant and keeps retries idempotent', async () => {
    const { stripe, provider, session } = fixture();
    const create = vi.spyOn(stripe.checkout.sessions, 'create').mockResolvedValue(session as never);
    const page = await provider.createSession(input);
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        allowed_payment_method_types: ['mobilepay'],
        line_items: [
          expect.objectContaining({
            price_data: expect.objectContaining({ unit_amount: 12050, currency: 'dkk' }),
          }),
        ],
      }),
      { stripeAccount: 'acct_one', idempotencyKey: 'checkout:payment1' },
    );
    expect(page.charges).toEqual([
      { reference: 'payment1', providerPaymentId: 'acct_one:cs_test_one' },
    ]);
    await expect(
      provider.createSession({ ...input, charges: [...input.charges, ...input.charges] }),
    ).rejects.toThrow();
    expect(create).toHaveBeenCalledTimes(1);
  });
  it('requires a signed test payment with the expected currency and account', async () => {
    const { provider, signed, session } = fixture();
    expect(await signed()).toMatchObject({
      type: 'payment.succeeded',
      amountOre: 12050,
      providerPaymentId: 'acct_one:cs_test_one',
    });
    expect(await signed({ livemode: true })).toBeNull();
    expect(await signed({ account: null })).toBeNull();
    expect(await signed({}, { ...session, currency: 'eur' })).toBe('ignored');
    expect(await signed({}, { ...session, payment_status: 'unpaid' })).toBe('ignored');
    expect(await provider.verifyWebhook(Buffer.from('{}'), {})).toBeNull();
  });
  it('refunds only the charge on the original connected account', async () => {
    const { stripe, provider, session } = fixture();
    vi.spyOn(stripe.checkout.sessions, 'retrieve').mockResolvedValue(session as never);
    const create = vi
      .spyOn(stripe.refunds, 'create')
      .mockResolvedValue({ id: 're_one', status: 'succeeded' } as never);
    const p = {
      providerPaymentId: 'acct_one:cs_test_one',
      accountId: 'acct_one',
      amountOre: 100,
      idempotencyKey: 'refund1',
    };
    await expect(provider.refund({ ...p, accountId: 'acct_two' })).rejects.toThrow();
    expect(await provider.refund(p)).toEqual({ providerRefundId: 're_one' });
    expect(create).toHaveBeenCalledWith(
      { payment_intent: 'pi_one', amount: 100 },
      { stripeAccount: 'acct_one', idempotencyKey: 'refund1' },
    );
  });
  it('maps account and expiry events independently', async () => {
    const { signed } = fixture();
    expect(await signed({ type: 'checkout.session.expired' })).toMatchObject({
      type: 'session.expired',
      sessionId: 'acct_one:cs_test_one',
    });
    expect(
      await signed(
        { type: 'account.updated' },
        { id: 'acct_one', charges_enabled: true, payouts_enabled: true },
      ),
    ).toMatchObject({
      type: 'account.updated',
      account: { accountId: 'acct_one', status: 'enabled' },
    });
  });
});

it('separates live and test Stripe responses without charging a card', async () => {
  const { stripe, session } = fixture();
  const live = new StripeConnectProvider(stripe, secret, true);
  const create = vi
    .spyOn(stripe.checkout.sessions, 'create')
    .mockResolvedValueOnce(session as never);
  await expect(live.createSession(input)).rejects.toThrow();
  create.mockResolvedValueOnce({ ...session, livemode: true } as never);
  await expect(live.createSession(input)).resolves.toMatchObject({ url: session.url });
});

import type Stripe from 'stripe';
import {
  PaymentProviderError,
  type PaymentProvider,
  type PaymentEvent,
  type ProviderCharge,
} from './payment-provider.js';

type Input<K extends 'createSession' | 'createOnboardingLink' | 'refund'> = Parameters<
  PaymentProvider[K]
>[0];
const scoped = (account: string, session: string) => account + ':' + session;
const asDate = (seconds: number) => new Date(seconds * 1000);
const idOf = (value: string | { id: string } | null | undefined) =>
  typeof value === 'string' ? value : value?.id;

// A Checkout Session belongs to exactly one connected account. Use its scoped ID
// throughout: Stripe creates the PaymentIntent only when the customer pays.
export class StripeConnectProvider implements PaymentProvider {
  readonly name = 'stripe';
  readonly methods = ['card', 'mobilepay'] as const;
  readonly separateSessions = true;

  constructor(
    private readonly stripe: Stripe,
    private readonly secret: string,
    readonly live = false,
  ) {}

  private async request<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch {
      throw new PaymentProviderError('Stripe Connect request failed');
    }
  }

  async createOnboardingLink(p: Input<'createOnboardingLink'>) {
    return this.request(async () => {
      const accountId =
        p.accountId ??
        (
          await this.stripe.accounts.create(
            {
              type: 'standard',
              country: 'DK',
              metadata: { restaurantId: p.restaurantId },
            },
            { idempotencyKey: 'restaurant:' + p.restaurantId },
          )
        ).id;
      const link = await this.stripe.accountLinks.create({
        account: accountId,
        type: 'account_onboarding',
        return_url: p.returnUrl,
        refresh_url: p.returnUrl,
      });
      return { accountId, url: link.url, expiresAt: asDate(link.expires_at) };
    });
  }

  async createSession(p: Input<'createSession'>) {
    const charge = p.charges[0];
    if (!charge || p.charges.length !== 1)
      throw new PaymentProviderError('One restaurant per Stripe session');
    return this.request(async () => {
      const metadata = { restaurantPayment: charge.reference, checkout: p.reference };
      const s = await this.stripe.checkout.sessions.create(
        {
          mode: 'payment',
          allowed_payment_method_types: [p.method],
          client_reference_id: p.reference,
          metadata,
          payment_intent_data: { metadata },
          success_url: p.returnUrl,
          cancel_url: p.returnUrl.replace('?payment=return', '?payment=cancel'),
          line_items: [
            {
              quantity: 1,
              price_data: {
                currency: 'dkk',
                unit_amount: charge.amountOre,
                product_data: { name: charge.description },
              },
            },
          ],
        },
        { stripeAccount: charge.accountId, idempotencyKey: 'checkout:' + charge.reference },
      );
      if (!s.url || s.livemode !== this.live || s.status !== 'open')
        throw new PaymentProviderError('Invalid Stripe session');
      const sessionId = scoped(charge.accountId, s.id);
      return {
        sessionId,
        url: s.url,
        expiresAt: p.expiresAt,
        charges: [{ reference: charge.reference, providerPaymentId: sessionId }],
      };
    });
  }

  async expireSession(sessionId: string) {
    const [stripeAccount, id] = sessionId.split(':');
    if (!stripeAccount || !id) throw new PaymentProviderError('Invalid scoped Stripe ID');
    await this.request(() => this.stripe.checkout.sessions.expire(id, {}, { stripeAccount }));
  }

  async refund(p: Input<'refund'>) {
    const [stripeAccount, id] = p.providerPaymentId.split(':');
    if (!id || !stripeAccount || stripeAccount !== p.accountId)
      throw new PaymentProviderError('Wrong Stripe account');
    return this.request(async () => {
      const session = await this.stripe.checkout.sessions.retrieve(id, {}, { stripeAccount });
      const intent = idOf(session.payment_intent);
      if (
        !intent ||
        session.currency !== 'dkk' ||
        session.payment_status !== 'paid' ||
        session.livemode !== this.live
      )
        throw new PaymentProviderError('Invalid Stripe charge');
      const refund = await this.stripe.refunds.create(
        { payment_intent: intent, amount: p.amountOre },
        { stripeAccount, idempotencyKey: p.idempotencyKey },
      );
      if (refund.status !== 'succeeded') throw new PaymentProviderError('Refund not confirmed');
      return { providerRefundId: refund.id };
    });
  }

  async verifyWebhook(
    raw: Buffer,
    headers: Record<string, string | undefined>,
  ): Promise<PaymentEvent | null | 'ignored'> {
    let e: Stripe.Event;
    try {
      e = this.stripe.webhooks.constructEvent(raw, headers['stripe-signature'] ?? '', this.secret);
    } catch {
      return null;
    }
    const account = e.account;
    if (!account || e.livemode !== this.live) return null;
    const base = { id: e.id, occurredAt: asDate(e.created) };
    switch (e.type) {
      case 'account.updated': {
        const a = e.data.object;
        if (a.id !== account) return null;
        return {
          ...base,
          type: 'account.updated',
          account: {
            accountId: account,
            status: a.charges_enabled ? 'enabled' : a.details_submitted ? 'restricted' : 'pending',
            chargesEnabled: a.charges_enabled,
            payoutsEnabled: a.payouts_enabled,
          },
        };
      }
      case 'checkout.session.completed':
      case 'checkout.session.async_payment_succeeded':
      case 'checkout.session.async_payment_failed':
      case 'checkout.session.expired': {
        const s = e.data.object;
        if (!s.metadata?.restaurantPayment || s.currency !== 'dkk' || s.mode !== 'payment')
          return 'ignored';
        const providerPaymentId = scoped(account, s.id);
        if (e.type === 'checkout.session.expired')
          return { ...base, type: 'session.expired', sessionId: providerPaymentId };
        if (e.type === 'checkout.session.async_payment_failed')
          return {
            ...base,
            type: 'payment.failed',
            providerPaymentId,
            reason: 'async_payment_failed',
          };
        if (s.payment_status !== 'paid' || !s.amount_total) return 'ignored';
        return { ...base, type: 'payment.succeeded', providerPaymentId, amountOre: s.amount_total };
      }
      case 'charge.dispute.created':
      case 'refund.created':
      case 'refund.updated': {
        const obj = e.data.object;
        const intent = idOf(obj.payment_intent);
        if (
          !intent ||
          obj.currency !== 'dkk' ||
          (obj.object === 'refund' && obj.status !== 'succeeded')
        )
          return 'ignored';
        const sessions = await this.request(() =>
          this.stripe.checkout.sessions.list(
            { payment_intent: intent, limit: 1 },
            { stripeAccount: account },
          ),
        );
        const s = sessions.data[0];
        if (!s?.metadata?.restaurantPayment) return 'ignored';
        const common = { ...base, providerPaymentId: scoped(account, s.id), amountOre: obj.amount };
        return obj.object === 'refund'
          ? { ...common, type: 'refund.succeeded', providerRefundId: obj.id }
          : { ...common, type: 'chargeback.created', reason: obj.reason };
      }
      default:
        return 'ignored';
    }
  }

  async listCharges({
    from,
    to,
    accounts,
  }: {
    from: Date;
    to: Date;
    accounts: string[];
  }): Promise<ProviderCharge[]> {
    const rows: ProviderCharge[] = [];
    for (const accountId of accounts) {
      const sessions = this.stripe.checkout.sessions.list(
        {
          created: { gte: Math.floor(+from / 1000), lt: Math.floor(+to / 1000) },
          limit: 100,
          expand: ['data.payment_intent.latest_charge'],
        },
        { stripeAccount: accountId },
      );
      for await (const s of sessions) {
        if (!s.metadata?.restaurantPayment || s.currency !== 'dkk' || s.livemode !== this.live)
          continue;
        const pi = s.payment_intent;
        const charge = pi && typeof pi !== 'string' ? pi.latest_charge : null;
        rows.push({
          providerPaymentId: scoped(accountId, s.id),
          accountId,
          amountOre: s.amount_total ?? 0,
          status:
            s.payment_status === 'paid'
              ? 'succeeded'
              : s.status === 'expired'
                ? 'failed'
                : 'pending',
          amountRefundedOre: charge && typeof charge !== 'string' ? charge.amount_refunded : 0,
          createdAt: asDate(s.created),
        });
      }
    }
    return rows;
  }
}

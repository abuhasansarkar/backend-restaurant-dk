import type { PaymentAccount, PaymentSession } from '../models/online-payments.js';
import type { CheckoutPaymentStatus } from '../services/online-payment.service.js';

/** Online payments (F25). Ids of the PSP's accounts are shown only to the owner. */

export const paymentAccountView = (a: PaymentAccount) => ({
  provider: a.provider,
  accountId: a.accountId,
  status: a.status,
  chargesEnabled: a.chargesEnabled,
  payoutsEnabled: a.payoutsEnabled,
  updatedAt: a.updatedAt.toISOString(),
});

export const paymentAccountStateView = (s: {
  provider: string | null;
  account: PaymentAccount | null;
  live: boolean;
  platformEnabled: boolean;
  available: boolean;
}) => ({
  provider: s.provider,
  account: s.account ? paymentAccountView(s.account) : null,
  live: s.live,
  platformEnabled: s.platformEnabled,
  available: s.available,
});

/** Where the customer pays: the PSP's hosted page (no card data passes through us). */
export const paymentSessionView = (s: PaymentSession | null, now = new Date()) =>
  s
    ? {
        provider: s.provider,
        sessionId: s.providerSessionId,
        method: s.method,
        status: s.status === 'open' && s.expiresAt <= now ? 'expired' : s.status,
        url: s.status === 'open' && s.expiresAt > now ? s.url : null,
        expiresAt: s.expiresAt.toISOString(),
      }
    : null;

export const paymentStatusView = (s: CheckoutPaymentStatus) => ({
  checkoutId: s.checkoutId,
  status: s.status,
  session: paymentSessionView(s.session),
  orders: s.orders,
});

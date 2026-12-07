import type { Request, RequestHandler } from 'express';
import type { RestaurantTenantContext } from '../middlewares/tenant.js';
import type { CheckoutService } from '../services/checkout.service.js';
import type { OnlinePaymentService } from '../services/online-payment.service.js';
import { auditContextFromRequest } from '../services/audit.service.js';
import type { AdminRefundBody } from '../validators/online-payment.validators.js';
import { refundView } from '../views/payment.view.js';
import {
  paymentAccountStateView,
  paymentAccountView,
  paymentStatusView,
} from '../views/online-payment.view.js';
import { actorOf } from './checkout.controller.js';

export function createOnlinePaymentController({
  online,
  checkouts,
}: {
  online: OnlinePaymentService;
  checkouts: CheckoutService;
}) {
  const restaurantId = (req: Request) => (req.tenant as RestaurantTenantContext).restaurantId;

  /** PSP webhooks: the raw body is checked by the provider's adapter. */
  const webhook: RequestHandler = async (req, res) => {
    const { provider } = req.valid.params as { provider: string };
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const result = await online.webhook(
      provider,
      raw,
      req.headers as Record<string, string | undefined>,
    );
    res.json(result);
  };

  /** After the redirect back from the PSP: never trust the redirect, ask here. */
  const paymentStatus: RequestHandler = async (req, res) => {
    const { checkoutId } = req.valid.params as { checkoutId: string };
    await checkouts.get(actorOf(req), checkoutId); // the caller's own checkout, or 404
    let status = await online.status(checkoutId);
    if (
      status.status === 'awaiting_payment' &&
      (!status.session || status.session.status !== 'open')
    ) {
      await online.ensureSession(checkoutId);
      status = await online.status(checkoutId);
    }
    res.set('Cache-Control', 'private, no-store');
    res.json(paymentStatusView(status));
  };

  const account: RequestHandler = async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    res.json(paymentAccountStateView(await online.account(restaurantId(req))));
  };

  const onboardingLink: RequestHandler = async (req, res) => {
    const r = await online.onboardingLink(restaurantId(req), auditContextFromRequest(req));
    res.set('Cache-Control', 'private, no-store');
    res.status(201).json({
      url: r.url,
      expiresAt: r.expiresAt.toISOString(),
      account: paymentAccountView(r.account),
    });
  };

  /** Support refunds an online-paid order (any restaurant), with a reason. */
  const adminRefund: RequestHandler = async (req, res) => {
    const { orderId } = req.valid.params as { orderId: string };
    const body = req.valid.body as AdminRefundBody;
    const refund = await online.refund({
      orderId,
      amountOre: body.amountOre,
      reason: body.reason,
      audit: auditContextFromRequest(req),
    });
    res.status(201).json({ refund: refundView(refund!) });
  };

  return { webhook, paymentStatus, account, onboardingLink, adminRefund };
}

export type OnlinePaymentController = ReturnType<typeof createOnlinePaymentController>;

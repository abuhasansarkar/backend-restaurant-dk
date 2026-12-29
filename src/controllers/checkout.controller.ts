import type { Request, RequestHandler } from 'express';
import { IDEMPOTENCY_KEY_PATTERN } from '../config/checkout.js';
import type {
  CheckoutActor,
  CheckoutDetail,
  CheckoutService,
} from '../services/checkout.service.js';
import { CheckoutErrors } from '../services/checkout.service.js';
import type { IdempotencyService } from '../services/idempotency.service.js';
import { COOKIES } from '../utils/cookies.js';
import { sha256 } from '../utils/crypto.js';
import { AppError } from '../utils/errors.js';
import { stableStringify } from '../utils/order-number.js';
import {
  encodeOrdersCursor,
  type CheckoutQuoteBody,
  type MyOrdersQuery,
  type PlaceCheckoutBody,
} from '../validators/checkout.validators.js';
import { checkoutQuoteView, checkoutView } from '../views/checkout.view.js';
import { paymentSessionView } from '../views/online-payment.view.js';
import type { OnlinePaymentService } from '../services/online-payment.service.js';

const PLACE_ROUTE = 'POST /checkouts';

/**
 * Signed-in customers check out their own cart; guests need a verified phone (the `rdk_guest`
 * cookie from the SMS code) and the cart cookie.
 */
export function actorOf(req: Request): CheckoutActor | null {
  if (req.auth) return { kind: 'customer', userId: req.auth.userId };
  if (req.guest) {
    return {
      kind: 'guest',
      phone: req.guest.phone,
      cartToken: (req.cookies as Record<string, string | undefined>)?.[COOKIES.cart],
    };
  }
  return null;
}

/** Per caller: the user id, or a hash of the guest's phone (never the raw number). */
export const idempotencyScope = (actor: CheckoutActor) =>
  actor.kind === 'customer' ? `u:${actor.userId}` : `g:${sha256(actor.phone)}`;

export function createCheckoutController({
  checkouts,
  idempotency,
  online,
}: {
  checkouts: CheckoutService;
  idempotency: IdempotencyService;
  /** F25: opens the PSP's payment page for online orders. */
  online?: Pick<OnlinePaymentService, 'ensureSession'>;
}) {
  const quote: RequestHandler = async (req, res) => {
    const actor = actorOf(req) ?? {
      kind: 'guest' as const,
      phone: '',
      cartToken: (req.cookies as Record<string, string | undefined>)?.[COOKIES.cart],
    };
    const result = await checkouts.quote(actor, req.valid.body as CheckoutQuoteBody);
    res.set('Cache-Control', 'private, no-store');
    res.json(checkoutQuoteView(result));
  };

  /** Runs before body validation, so a missing key is reported first. */
  const requireKey: RequestHandler = (req, _res, next) => {
    const key = req.get('idempotency-key');
    next(
      key && IDEMPOTENCY_KEY_PATTERN.test(key)
        ? undefined
        : new AppError(
            'IDEMPOTENCY_KEY_REQUIRED',
            400,
            'Send a unique Idempotency-Key header (8–100 characters: letters, digits, _ . : -)',
          ),
    );
  };

  const place: RequestHandler = async (req, res) => {
    const key = req.get('idempotency-key')!;
    const actor = actorOf(req);
    if (!actor) throw CheckoutErrors.phoneNotVerified();
    const body = req.valid.body as PlaceCheckoutBody;
    const scope = idempotencyScope(actor);
    const respond = async (detail: CheckoutDetail) => {
      const awaiting = detail.orders.some((o) => o.order.status === 'awaiting_payment');
      // A PSP hiccup leaves `paymentSession` null: GET …/payment-status opens it later.
      const session = awaiting && online ? await online.ensureSession(detail.checkout.id) : null;
      return {
        status: 201,
        // Only checkouts with online orders have a payment page.
        body: awaiting
          ? { ...checkoutView(detail), paymentSession: paymentSessionView(session) }
          : checkoutView(detail),
      };
    };
    const result = await idempotency.run(
      { scope, key, route: PLACE_ROUTE, requestHash: sha256(stableStringify(body)) },
      async () => respond(await checkouts.place(actor, body, { scope, key })),
      {
        // F30 B: the checkout exists already (a crash after its commit): answer with it.
        recover: async () => {
          const detail = await checkouts.findByIdempotency(scope, key);
          return detail ? respond(detail) : null;
        },
        recoverOn: (err) => err instanceof AppError && err.code === 'IDEMPOTENCY_IN_PROGRESS',
      },
    );
    res.set('Cache-Control', 'private, no-store');
    if (result.replayed) res.set('Idempotent-Replayed', 'true');
    res.status(result.status).json(result.body);
  };

  const get: RequestHandler = async (req, res) => {
    const { checkoutId } = req.valid.params as { checkoutId: string };
    const detail = await checkouts.get(actorOf(req), checkoutId);
    res.set('Cache-Control', 'private, no-store');
    res.json(checkoutView(detail));
  };

  const myOrders: RequestHandler = async (req, res) => {
    const page = await checkouts.myOrders(req.auth!.userId, req.valid.query as MyOrdersQuery);
    res.set('Cache-Control', 'private, no-store');
    res.json({
      items: page.items.map(checkoutView),
      nextCursor: page.next ? encodeOrdersCursor(page.next.createdAt, page.next.id) : null,
    });
  };

  const recover: RequestHandler = async (req, res) => {
    const actor = actorOf(req);
    if (!actor) throw CheckoutErrors.phoneNotVerified();
    const existing = await checkouts.findByIdempotency(
      idempotencyScope(actor),
      req.get('idempotency-key')!,
    );
    res
      .set('Cache-Control', 'private, no-store')
      .json({ checkoutId: existing?.checkout.id ?? null });
  };
  return { recover, quote, requireKey, place, get, myOrders };
}

export type CheckoutController = ReturnType<typeof createCheckoutController>;

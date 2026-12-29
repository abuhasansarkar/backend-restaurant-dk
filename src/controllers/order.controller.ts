import type { Request, RequestHandler, Response } from 'express';
import { IDEMPOTENCY_KEY_PATTERN } from '../config/checkout.js';
import { hasPermission, type RestaurantTenantContext } from '../middlewares/tenant.js';
import { auditContextFromRequest } from '../services/audit.service.js';
import type { IdempotencyService } from '../services/idempotency.service.js';
import type { OrderChangeService } from '../services/order-change.service.js';
import type { OrderService, StaffContext } from '../services/order.service.js';
import { sha256 } from '../utils/crypto.js';
import { AppError } from '../utils/errors.js';
import { stableStringify } from '../utils/order-number.js';
import type {
  AcceptOrderBody,
  AdminCancelBody,
  ChangeOrderBody,
  CustomerCancelBody,
  MerchantOrdersQuery,
  OrderStatusBody,
  RejectOrderBody,
} from '../validators/order.validators.js';
import { encodeOrderCursor } from '../validators/order.validators.js';
import { customerOrderView } from '../views/checkout.view.js';
import { merchantOrderDetailView, merchantOrderView } from '../views/order.view.js';
import { actorOf } from './checkout.controller.js';

/** The signed-in staff member acting in the route's restaurant (shared with the kitchen, F19). */
export function staffContext(req: Request): StaffContext {
  const tenant = req.tenant as RestaurantTenantContext;
  return {
    restaurantId: tenant.restaurantId,
    userId: tenant.userId,
    role: tenant.roles.includes('owner') ? 'owner' : (tenant.roles[0] ?? 'staff'),
    can: (permission) => hasPermission(tenant, permission),
  };
}

export function createOrderController({
  orders,
  changes,
  idempotency,
}: {
  orders: OrderService;
  changes: OrderChangeService;
  idempotency: IdempotencyService;
}) {
  const params = (req: Request) => req.valid.params as { restaurantId: string; orderId: string };

  /** 🔁 An Idempotency-Key is optional here: the version check already stops double changes. */
  async function maybeIdempotent(
    req: Request,
    res: Response,
    route: string,
    run: () => Promise<unknown>,
  ) {
    const key = req.get('idempotency-key');
    res.set('Cache-Control', 'private, no-store');
    if (!key) {
      res.json(await run());
      return;
    }
    if (!IDEMPOTENCY_KEY_PATTERN.test(key)) {
      throw new AppError('IDEMPOTENCY_KEY_REQUIRED', 400, 'Idempotency-Key has an invalid format');
    }
    const result = await idempotency.run(
      {
        scope: `u:${req.auth!.userId}`,
        key,
        route: `${route} ${params(req).orderId}`,
        requestHash: sha256(stableStringify(req.valid.body ?? {})),
      },
      async () => ({ status: 200, body: await run() }),
      {
        // F30 B: the action committed before a crash: answer with the order as it is now.
        recover: async () => {
          const { restaurantId, orderId } = params(req);
          return {
            status: 200,
            body: merchantOrderDetailView(await orders.get(restaurantId, orderId)),
          };
        },
      },
    );
    if (result.replayed) res.set('Idempotent-Replayed', 'true');
    res.status(result.status).json(result.body);
  }

  const list: RequestHandler = async (req, res) => {
    const query = req.valid.query as MerchantOrdersQuery;
    const page = await orders.list(params(req).restaurantId, query);
    res.set('Cache-Control', 'private, no-store');
    res.json({
      items: page.items.map((o) => merchantOrderView(o)),
      nextCursor: page.next ? encodeOrderCursor(page.next.createdAt, page.next.id) : null,
    });
  };

  const get: RequestHandler = async (req, res) => {
    const { restaurantId, orderId } = params(req);
    res.set('Cache-Control', 'private, no-store');
    res.json(merchantOrderDetailView(await orders.get(restaurantId, orderId)));
  };

  const accept: RequestHandler = async (req, res) =>
    maybeIdempotent(req, res, 'order.accept', async () =>
      merchantOrderDetailView(
        await orders.accept(
          staffContext(req),
          params(req).orderId,
          req.valid.body as AcceptOrderBody,
        ),
      ),
    );

  const reject: RequestHandler = async (req, res) =>
    maybeIdempotent(req, res, 'order.reject', async () =>
      merchantOrderDetailView(
        await orders.reject(
          staffContext(req),
          params(req).orderId,
          req.valid.body as RejectOrderBody,
        ),
      ),
    );

  const status: RequestHandler = async (req, res) =>
    maybeIdempotent(req, res, 'order.status', async () =>
      merchantOrderDetailView(
        await orders.setStatus(
          staffContext(req),
          params(req).orderId,
          req.valid.body as OrderStatusBody,
        ),
      ),
    );

  /** F34: remove, lower or replace lines. */
  const change: RequestHandler = async (req, res) =>
    maybeIdempotent(req, res, 'order.change', async () =>
      merchantOrderDetailView(
        await changes.change(
          staffContext(req),
          auditContextFromRequest(req),
          params(req).orderId,
          req.valid.body as ChangeOrderBody,
        ),
      ),
    );

  /** POST /orders/:orderId/cancel — the customer or guest who placed it. */
  const cancelByCustomer: RequestHandler = async (req, res) => {
    const { orderId } = req.valid.params as { orderId: string };
    const body = req.valid.body as CustomerCancelBody;
    const order = await orders.cancelByCustomer(actorOf(req), orderId, body.version);
    res.set('Cache-Control', 'private, no-store');
    res.json(
      customerOrderView({
        order,
        slug: null,
        payment: null,
        items: [],
        changes: [],
        unread: { customer: 0, restaurant: 0 },
      }),
    );
  };

  /** POST /admin/orders/:orderId/cancel — support, with a reason (audited). */
  const cancelByAdmin: RequestHandler = async (req, res) => {
    const { orderId } = req.valid.params as { orderId: string };
    const detail = await orders.cancelByAdmin(
      auditContextFromRequest(req),
      orderId,
      req.valid.body as AdminCancelBody,
    );
    res.json(merchantOrderDetailView(detail));
  };

  return { list, get, accept, reject, status, change, cancelByCustomer, cancelByAdmin };
}

export type OrderController = ReturnType<typeof createOrderController>;

import type { Request, RequestHandler, Response } from 'express';
import { IDEMPOTENCY_KEY_PATTERN } from '../config/checkout.js';
import { hasPermission, type RestaurantTenantContext } from '../middlewares/tenant.js';
import { auditContextFromRequest } from '../services/audit.service.js';
import type { CommittedRecord, IdempotencyService } from '../services/idempotency.service.js';
import type { OrderService, StaffContext } from '../services/order.service.js';
import type { PaymentService } from '../services/payment.service.js';
import { sha256 } from '../utils/crypto.js';
import { AppError } from '../utils/errors.js';
import { stableStringify } from '../utils/order-number.js';
import type {
  AdjustmentBody,
  ExportQuery,
  MarkPaidBody,
  ReconcileBody,
  RefundBody,
  ShiftsQuery,
  SummaryQuery,
} from '../validators/payment.validators.js';
import { merchantOrderDetailView } from '../views/order.view.js';
import {
  paymentsCsv,
  refundView,
  shiftDetailView,
  shiftSummaryView,
} from '../views/payment.view.js';

function staffContext(req: Request): StaffContext {
  const tenant = req.tenant as RestaurantTenantContext;
  return {
    restaurantId: tenant.restaurantId,
    userId: tenant.userId,
    role: tenant.roles.includes('owner') ? 'owner' : (tenant.roles[0] ?? 'staff'),
    can: (permission) => hasPermission(tenant, permission),
  };
}

export function createPaymentController({
  payments,
  orders,
  idempotency,
}: {
  payments: PaymentService;
  orders: OrderService;
  idempotency: IdempotencyService;
}) {
  const orderId = (req: Request) => (req.valid.params as { orderId: string }).orderId;
  const shiftId = (req: Request) => (req.valid.params as { shiftId: string }).shiftId;

  /** 🔁 An optional Idempotency-Key: a repeat returns the stored answer. */
  async function idempotent(
    req: Request,
    res: Response,
    route: string,
    run: () => Promise<{ status: number; body: unknown }>,
    recover: (record: CommittedRecord) => Promise<{ status: number; body: unknown } | null>,
  ) {
    res.set('Cache-Control', 'private, no-store');
    const key = req.get('idempotency-key');
    if (!key) {
      const out = await run();
      res.status(out.status).json(out.body);
      return;
    }
    if (!IDEMPOTENCY_KEY_PATTERN.test(key)) {
      throw new AppError('IDEMPOTENCY_KEY_REQUIRED', 400, 'Idempotency-Key has an invalid format');
    }
    const result = await idempotency.run(
      {
        scope: `u:${req.auth!.userId}`,
        key,
        route: `${route} ${orderId(req)}`,
        requestHash: sha256(stableStringify(req.valid.body ?? {})),
      },
      run,
      // F30 B: the action committed before a crash: rebuild its answer from the records.
      { recover },
    );
    if (result.replayed) res.set('Idempotent-Replayed', 'true');
    res.status(result.status).json(result.body);
  }

  const orderDetail = async (ctx: StaffContext, id: string) =>
    merchantOrderDetailView(await orders.get(ctx.restaurantId, id));

  const markPaid: RequestHandler = (req, res) =>
    idempotent(
      req,
      res,
      'payment.markPaid',
      async () => {
        const ctx = staffContext(req);
        await payments.markPaid(
          ctx,
          orderId(req),
          req.valid.body as MarkPaidBody,
          auditContextFromRequest(req),
        );
        return { status: 200, body: await orderDetail(ctx, orderId(req)) };
      },
      async () => ({ status: 200, body: await orderDetail(staffContext(req), orderId(req)) }),
    );

  const refund: RequestHandler = (req, res) =>
    idempotent(
      req,
      res,
      'payment.refund',
      async () => {
        const ctx = staffContext(req);
        const r = await payments.refund(
          ctx,
          orderId(req),
          req.valid.body as RefundBody,
          auditContextFromRequest(req),
        );
        return {
          status: 201,
          body: { refund: refundView(r), order: await orderDetail(ctx, orderId(req)) },
        };
      },
      async (record) => {
        const ctx = staffContext(req);
        const r = await payments.refundRecordedSince(
          ctx.restaurantId,
          orderId(req),
          ctx.userId,
          record.createdAt,
        );
        return r
          ? {
              status: 201,
              body: { refund: refundView(r), order: await orderDetail(ctx, orderId(req)) },
            }
          : null;
      },
    );

  const listShifts: RequestHandler = async (req, res) => {
    const ctx = staffContext(req);
    const rows = await payments.listShifts(ctx.restaurantId, req.valid.query as ShiftsQuery);
    res.set('Cache-Control', 'private, no-store');
    res.json({ items: rows.map(shiftSummaryView) });
  };

  const getShift: RequestHandler = async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    res.json(
      shiftDetailView(await payments.getShift(staffContext(req).restaurantId, shiftId(req))),
    );
  };

  const reconcile: RequestHandler = async (req, res) => {
    const detail = await payments.reconcile(
      staffContext(req),
      shiftId(req),
      req.valid.body as ReconcileBody,
      auditContextFromRequest(req),
    );
    res.json(shiftDetailView(detail));
  };

  const adjust: RequestHandler = async (req, res) => {
    const detail = await payments.adjust(
      staffContext(req),
      shiftId(req),
      req.valid.body as AdjustmentBody,
      auditContextFromRequest(req),
    );
    res.status(201).json(shiftDetailView(detail));
  };

  const summary: RequestHandler = async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    res.json(
      await payments.summary(staffContext(req).restaurantId, req.valid.query as SummaryQuery),
    );
  };

  /** CSV for the accountant (F17 production checklist): one row per order in the range. */
  const exportCsv: RequestHandler = async (req, res) => {
    const query = req.valid.query as ExportQuery;
    const ctx = staffContext(req);
    const { from, to, items } = await payments.exportRows(ctx.restaurantId, query);
    const name = from === to ? `betalinger-${from}.csv` : `betalinger-${from}_${to}.csv`;
    res.set('Cache-Control', 'private, no-store');
    res.set('Content-Disposition', `attachment; filename="${name}"`);
    res.type('text/csv; charset=utf-8').send(paymentsCsv(items, query.lang));
  };

  return { markPaid, refund, listShifts, getShift, reconcile, adjust, summary, exportCsv };
}

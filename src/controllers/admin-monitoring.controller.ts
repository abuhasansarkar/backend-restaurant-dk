import type { Request, RequestHandler, Response } from 'express';
import { ADMIN_PAGE_SIZE } from '../config/admin.js';
import type {
  AdminMonitoringService,
  PaymentAccountQuery,
  PaymentSessionQuery,
  PosDeviceQuery,
  StatementQuery,
} from '../services/admin-monitoring.service.js';

/** AD12 terminals, SA08 online payments, SA09 statements: read-only, never cached. */
export function createAdminMonitoringController({
  monitoring,
}: {
  monitoring: AdminMonitoringService;
}) {
  const send = (res: Response, value: object) => {
    res.set('Cache-Control', 'private, no-store');
    res.json({ ...value, pageSize: ADMIN_PAGE_SIZE });
  };
  const q = <T>(req: Request) => req.valid.query as T;

  return {
    posDevices: (async (req, res) => {
      send(res, await monitoring.posDevices(q<PosDeviceQuery>(req)));
    }) satisfies RequestHandler,
    paymentSessions: (async (req, res) => {
      send(res, await monitoring.paymentSessions(q<PaymentSessionQuery>(req)));
    }) satisfies RequestHandler,
    paymentAccounts: (async (req, res) => {
      send(res, await monitoring.paymentAccounts(q<PaymentAccountQuery>(req)));
    }) satisfies RequestHandler,
    statements: (async (req, res) => {
      send(res, await monitoring.statements(q<StatementQuery>(req)));
    }) satisfies RequestHandler,
  };
}

export type AdminMonitoringController = ReturnType<typeof createAdminMonitoringController>;

import type { Request, RequestHandler, Response } from 'express';
import { merchantTenant, type RestaurantTenantContext } from '../middlewares/tenant.js';
import { auditContextFromRequest } from '../services/audit.service.js';
import type { TerminalService } from '../services/terminal.service.js';
import type { ConnectBody, MatchBody, TerminalTxQuery } from '../validators/terminal.validators.js';
import { posDeviceView } from '../views/onboarding.view.js';
import { terminalTxView } from '../views/terminal.view.js';

/** POS terminal integration (F24): vendor webhooks, connecting terminals, the matching queue. */
export function createTerminalController(terminals: TerminalService) {
  const h = (fn: (req: Request, res: Response) => Promise<void>): RequestHandler => fn;
  const send = (res: Response, value: unknown, status = 200) => {
    res.set('Cache-Control', 'private, no-store');
    res.status(status).json(value);
  };
  const restaurantOf = (req: Request) => (req.tenant as RestaurantTenantContext).restaurantId;
  const txId = (req: Request) => (req.valid.params as { txId: string }).txId;

  return {
    webhook: h(async (req, res) => {
      const { provider } = req.valid.params as { provider: string };
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const headers = Object.fromEntries(
        Object.entries(req.headers).map(([k, v]) => [k, Array.isArray(v) ? v[0] : v]),
      );
      send(res, await terminals.webhook(provider, raw, headers));
    }),
    connect: h(async (req, res) => {
      const device = await terminals.connect(
        merchantTenant(req).merchantId,
        (req.valid.params as { posDeviceId: string }).posDeviceId,
        req.valid.body as ConnectBody,
        auditContextFromRequest(req),
      );
      send(res, posDeviceView(device));
    }),
    list: h(async (req, res) => {
      const r = await terminals.list(restaurantOf(req), req.valid.query as TerminalTxQuery);
      send(res, { items: r.items.map(terminalTxView), nextCursor: r.nextCursor });
    }),
    match: h(async (req, res) => {
      const r = await terminals.match(
        restaurantOf(req),
        txId(req),
        req.valid.body as MatchBody,
        auditContextFromRequest(req),
      );
      send(res, terminalTxView(r));
    }),
    unmatch: h(async (req, res) => {
      const tx = await terminals.unmatch(
        restaurantOf(req),
        txId(req),
        auditContextFromRequest(req),
      );
      send(res, terminalTxView({ tx, match: null }));
    }),
  };
}

export type TerminalController = ReturnType<typeof createTerminalController>;

import type { Request, RequestHandler, Response } from 'express';
import type { AuthConfig } from '../config/app-config.js';
import { auditContextFromRequest } from '../services/audit.service.js';
import type { PrivacyService } from '../services/privacy.service.js';
import { clearSessionCookies } from '../utils/cookies.js';
import type { ReauthBodyInput, SaveConsentsBody } from '../validators/privacy.validators.js';
import { dataExportView } from '../views/privacy.view.js';

/** /api/v1/me privacy handlers (F22). Nothing here is cached. */
export function createPrivacyController(privacy: PrivacyService, config: AuthConfig) {
  const user = (req: Request) => req.auth!.userId;
  const id = (req: Request) => (req.valid.params as { id: string }).id;
  const send = (res: Response, value: unknown, status = 200) => {
    res.set('Cache-Control', 'private, no-store');
    res.status(status).json(value);
  };
  const h = (fn: (req: Request, res: Response) => Promise<void>): RequestHandler => fn;

  return {
    consents: h(async (req, res) => send(res, { items: await privacy.consents(user(req)) })),
    saveConsents: h(async (req, res) =>
      send(res, {
        items: await privacy.saveConsents(user(req), req.valid.body as SaveConsentsBody),
      }),
    ),
    requestExport: h(async (req, res) => {
      const row = await privacy.requestExport(
        user(req),
        req.valid.body as ReauthBodyInput,
        auditContextFromRequest(req),
      );
      send(res, dataExportView(row), 202);
    }),
    exports: h(async (req, res) =>
      send(res, { items: (await privacy.listExports(user(req))).map(dataExportView) }),
    ),
    getExport: h(async (req, res) =>
      send(res, dataExportView(await privacy.getExport(user(req), id(req)))),
    ),
    download: h(async (req, res) => {
      const { row, json } = await privacy.download(user(req), id(req));
      const date = (row.readyAt ?? row.createdAt).toISOString().slice(0, 10);
      res.set('Cache-Control', 'private, no-store');
      res.set('Content-Disposition', `attachment; filename="restaurant-dk-data-${date}.json"`);
      res.type('application/json').send(json);
    }),
    deleteAccount: h(async (req, res) => {
      await privacy.deleteAccount(
        user(req),
        req.valid.body as ReauthBodyInput,
        auditContextFromRequest(req),
      );
      clearSessionCookies(res, config);
      res.status(204).end();
    }),
  };
}

export type PrivacyController = ReturnType<typeof createPrivacyController>;

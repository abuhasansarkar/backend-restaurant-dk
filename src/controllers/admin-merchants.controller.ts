import type { RequestHandler } from 'express';
import type { Db } from '../config/db.js';
import { auditContextFromRequest } from '../services/audit.service.js';
import type { AdminMerchantsService } from '../services/admin-merchants.service.js';
import { importSoldTerminals } from '../services/sold-terminals.service.js';
import { AppError } from '../utils/errors.js';
import type {
  ApplicationListQuery,
  ApproveBody,
  ReasonBody,
} from '../validators/onboarding.validators.js';
import {
  adminApplicationListItem,
  adminApplicationView,
  posDeviceView,
} from '../views/onboarding.view.js';

export function createAdminMerchantsController({
  db,
  admin,
}: {
  db: Db;
  admin: AdminMerchantsService;
}) {
  const id = (req: Parameters<RequestHandler>[0]) => (req.valid.params as { id: string }).id;

  const listApplications: RequestHandler = async (req, res) => {
    const result = await admin.listApplications(req.valid.query as ApplicationListQuery);
    res.json({ items: result.items.map(adminApplicationListItem), nextCursor: result.nextCursor });
  };

  const getApplication: RequestHandler = async (req, res) => {
    res.json(adminApplicationView(await admin.getApplication(id(req))));
  };

  const approve: RequestHandler = async (req, res) => {
    const result = await admin.approve(
      id(req),
      req.valid.body as ApproveBody,
      auditContextFromRequest(req),
    );
    res.json(adminApplicationView(result));
  };

  const reject: RequestHandler = async (req, res) => {
    const { reason } = req.valid.body as ReasonBody;
    res.json(
      adminApplicationView(await admin.reject(id(req), reason, auditContextFromRequest(req))),
    );
  };

  const suspend: RequestHandler = async (req, res) => {
    await admin.suspend(
      id(req),
      (req.valid.body as ReasonBody).reason,
      auditContextFromRequest(req),
    );
    res.status(204).end();
  };

  const reinstate: RequestHandler = async (req, res) => {
    await admin.reinstate(
      id(req),
      (req.valid.body as ReasonBody).reason,
      auditContextFromRequest(req),
    );
    res.status(204).end();
  };

  const deactivatePos: RequestHandler = async (req, res) => {
    const device = await admin.setPosDeviceActive(
      id(req),
      false,
      (req.valid.body as ReasonBody).reason,
      auditContextFromRequest(req),
    );
    res.json(posDeviceView(device));
  };

  const reactivatePos: RequestHandler = async (req, res) => {
    const device = await admin.setPosDeviceActive(
      id(req),
      true,
      (req.valid.body as ReasonBody).reason,
      auditContextFromRequest(req),
    );
    res.json(posDeviceView(device));
  };

  const importTerminals: RequestHandler = async (req, res) => {
    if (typeof req.body !== 'string' || !req.is('text/csv')) {
      throw new AppError('UNSUPPORTED_MEDIA_TYPE', 415, 'Send the file as text/csv');
    }
    const { dryRun } = req.valid.query as { dryRun: boolean };
    res.json(
      await importSoldTerminals(db, req.body, { dryRun, ctx: auditContextFromRequest(req) }),
    );
  };

  return {
    listApplications,
    getApplication,
    approve,
    reject,
    suspend,
    reinstate,
    deactivatePos,
    reactivatePos,
    importTerminals,
  };
}

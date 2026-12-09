import type { RequestHandler } from 'express';
import { AUDIT_MAX_RANGE_DAYS } from '../config/audit.js';
import type { Db } from '../config/db.js';
import { merchantTenant, restaurantTenant } from '../middlewares/tenant.js';
import { decodeAuditCursor, queryAuditLogs, type AuditQuery } from '../services/audit.service.js';
import { AppError } from '../utils/errors.js';
import type { AdminAuditQuery, MerchantActivityQuery } from '../validators/audit.validators.js';
import { adminAuditView, merchantActivityView } from '../views/audit.view.js';

const DAY_MS = 24 * 3600 * 1000;
const DEFAULT_RANGE_DAYS = 7;

/** Resolves the date range and cursor shared by both endpoints. */
function baseQuery(q: MerchantActivityQuery): AuditQuery {
  const to = q.to ? new Date(q.to) : new Date();
  const from = q.from ? new Date(q.from) : new Date(to.getTime() - DEFAULT_RANGE_DAYS * DAY_MS);
  if (from >= to) throw new AppError('INVALID_RANGE', 400, '`from` must be before `to`');
  if (to.getTime() - from.getTime() > AUDIT_MAX_RANGE_DAYS * DAY_MS) {
    throw new AppError(
      'RANGE_TOO_LARGE',
      400,
      `Date range is limited to ${AUDIT_MAX_RANGE_DAYS} days`,
      {
        maxDays: AUDIT_MAX_RANGE_DAYS,
      },
    );
  }
  let cursor: AuditQuery['cursor'];
  if (q.cursor) {
    const decoded = decodeAuditCursor(q.cursor);
    if (!decoded) throw new AppError('INVALID_CURSOR', 400, 'Invalid cursor');
    cursor = decoded;
  }
  return {
    from,
    to,
    limit: q.limit,
    ...(cursor ? { cursor } : {}),
    ...(q.action ? { action: q.action } : {}),
    ...(q.entity ? { entity: q.entity } : {}),
    ...(q.entityId ? { entityId: q.entityId } : {}),
  };
}

/** M19: staff-member filter for the merchant activity views. */
const staffActor = (q: MerchantActivityQuery) =>
  q.actor ? { actorUserId: q.actor, staffActorsOnly: true } : {};

export function createAuditController({ db }: { db: Db }) {
  const restaurantActivity: RequestHandler = async (req, res) => {
    const tenant = restaurantTenant(req);
    const result = await queryAuditLogs(db, {
      ...baseQuery(req.valid.query as MerchantActivityQuery),
      ...staffActor(req.valid.query as MerchantActivityQuery),
      merchantId: tenant.merchantId,
      restaurantId: tenant.restaurantId,
    });
    res.json({ items: result.items.map(merchantActivityView), nextCursor: result.nextCursor });
  };

  const merchantActivity: RequestHandler = async (req, res) => {
    const tenant = merchantTenant(req);
    const result = await queryAuditLogs(db, {
      ...baseQuery(req.valid.query as MerchantActivityQuery),
      ...staffActor(req.valid.query as MerchantActivityQuery),
      merchantId: tenant.merchantId,
    });
    res.json({ items: result.items.map(merchantActivityView), nextCursor: result.nextCursor });
  };

  const adminList: RequestHandler = async (req, res) => {
    const q = req.valid.query as AdminAuditQuery;
    const result = await queryAuditLogs(db, {
      ...baseQuery(q),
      ...(q.actor ? { actorUserId: q.actor } : {}),
      ...(q.merchantId ? { merchantId: q.merchantId } : {}),
      ...(q.restaurantId ? { restaurantId: q.restaurantId } : {}),
    });
    res.json({ items: result.items.map(adminAuditView), nextCursor: result.nextCursor });
  };

  return { restaurantActivity, merchantActivity, adminList };
}

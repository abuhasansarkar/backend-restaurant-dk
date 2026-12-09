import type { RequestHandler } from 'express';
import type { Db } from '../config/db.js';
import { MAINTENANCE_SETTING } from '../config/settings.js';
import { getSetting } from '../services/settings.service.js';
import { AppError } from '../utils/errors.js';

/** Seconds a client should wait before trying again while maintenance is on. */
export const MAINTENANCE_RETRY_AFTER_SECONDS = 300;

export const maintenanceError = () =>
  new AppError('MAINTENANCE', 503, 'Ordering is paused for maintenance; please try again shortly', {
    retryAfterSeconds: MAINTENANCE_RETRY_AFTER_SECONDS,
  });

/** SA03: refuses new orders while `platform.maintenance` is on (settings are cached 15 s). */
export function orderingOpen(db: Db): RequestHandler {
  return async (_req, res, next) => {
    try {
      if ((await getSetting(db, MAINTENANCE_SETTING)) === 1) {
        res.setHeader('Retry-After', String(MAINTENANCE_RETRY_AFTER_SECONDS));
        return next(maintenanceError());
      }
      next();
    } catch (err) {
      next(err);
    }
  };
}

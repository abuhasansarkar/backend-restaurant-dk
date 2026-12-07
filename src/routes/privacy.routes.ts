import { Router } from 'express';
import type { Redis } from 'ioredis';
import type { PrivacyController } from '../controllers/privacy.controller.js';
import { requireAuth } from '../middlewares/authenticate.js';
import { rateLimit } from '../middlewares/rateLimit.js';
import { validate } from '../middlewares/validate.js';
import { exportParams, reauthBody, saveConsentsBody } from '../validators/privacy.validators.js';

/** /api/v1/me privacy routes (F22): consents, "download my data", deleting the account. */
export function privacyRoutes(c: PrivacyController, redis: Redis) {
  const router = Router();
  // Password and code guesses: 10 per 15 minutes per account (closed if Redis is down).
  const reauthLimit = rateLimit(redis, {
    keyPrefix: 'me:reauth',
    points: 10,
    durationSeconds: 15 * 60,
    failOpen: false,
    key: (req) => req.auth?.userId ?? req.ip ?? 'unknown',
  });

  router.get('/consents', requireAuth, c.consents);
  router.put('/consents', requireAuth, validate({ body: saveConsentsBody }), c.saveConsents);
  router.post(
    '/exports',
    requireAuth,
    reauthLimit,
    validate({ body: reauthBody }),
    c.requestExport,
  );
  router.get('/exports', requireAuth, c.exports);
  router.get('/exports/:id', requireAuth, validate({ params: exportParams }), c.getExport);
  router.get('/exports/:id/download', requireAuth, validate({ params: exportParams }), c.download);
  router.delete('/', requireAuth, reauthLimit, validate({ body: reauthBody }), c.deleteAccount);
  return router;
}

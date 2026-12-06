import { Router } from 'express';
import type { createAuditController } from '../controllers/audit.controller.js';
import { authorizeAdmin } from '../middlewares/tenant.js';
import { validate } from '../middlewares/validate.js';
import { adminAuditQuery } from '../validators/audit.validators.js';

/** /api/v1/admin. Every route: admin role + completed TOTP + a named admin permission. */
export function adminRoutes(audit: ReturnType<typeof createAuditController>): Router {
  const router = Router();
  router.get(
    '/audit-logs',
    authorizeAdmin('admin.audit.read'),
    validate({ query: adminAuditQuery }),
    audit.adminList,
  );
  return router;
}

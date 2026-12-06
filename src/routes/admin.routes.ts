import express, { Router } from 'express';
import type { createAdminMerchantsController } from '../controllers/admin-merchants.controller.js';
import type { createAuditController } from '../controllers/audit.controller.js';
import type { MenuController } from '../controllers/menu.controller.js';
import type { OrderController } from '../controllers/order.controller.js';
import { adminCancelBody, orderParams } from '../validators/order.validators.js';
import { MENU_LIMITS } from '../config/menu.js';
import { importQuery as menuImportQuery } from '../validators/menu.validators.js';
import { authorizeAdmin } from '../middlewares/tenant.js';
import { validate } from '../middlewares/validate.js';
import { adminAuditQuery } from '../validators/audit.validators.js';
import {
  applicationListQuery,
  approveBody,
  idParams,
  importQuery,
  reasonBody,
} from '../validators/onboarding.validators.js';

/** /api/v1/admin. Every route: admin role + completed TOTP + a named admin permission. */
export function adminRoutes(c: {
  audit: ReturnType<typeof createAuditController>;
  merchants: ReturnType<typeof createAdminMerchantsController>;
  menu: MenuController;
  orders: OrderController;
}): Router {
  const router = Router();
  const review = authorizeAdmin('admin.merchant.review');
  const byId = validate({ params: idParams });

  router.get(
    '/audit-logs',
    authorizeAdmin('admin.audit.read'),
    validate({ query: adminAuditQuery }),
    c.audit.adminList,
  );

  // Merchant applications (F05)
  router.get(
    '/merchant-applications',
    review,
    validate({ query: applicationListQuery }),
    c.merchants.listApplications,
  );
  router.get('/merchant-applications/:id', review, byId, c.merchants.getApplication);
  router.post(
    '/merchant-applications/:id/approve',
    review,
    byId,
    validate({ body: approveBody }),
    c.merchants.approve,
  );
  router.post(
    '/merchant-applications/:id/reject',
    review,
    byId,
    validate({ body: reasonBody }),
    c.merchants.reject,
  );

  // Terminals (F05, D7)
  router.post(
    '/sold-terminals/import',
    review,
    express.text({ type: 'text/csv', limit: '10mb' }),
    validate({ query: importQuery }),
    c.merchants.importTerminals,
  );
  router.post(
    '/pos-devices/:id/deactivate',
    review,
    byId,
    validate({ body: reasonBody }),
    c.merchants.deactivatePos,
  );
  router.post(
    '/pos-devices/:id/reactivate',
    review,
    byId,
    validate({ body: reasonBody }),
    c.merchants.reactivatePos,
  );

  // Menu import for onboarding (F08): CSV or JSON, dry run by default.
  router.post(
    '/restaurants/:id/menu/import',
    review,
    byId,
    express.text({ type: 'text/csv', limit: MENU_LIMITS.importBytes }),
    validate({ query: menuImportQuery }),
    c.menu.adminImport,
  );

  // Merchant status (super admins)
  const suspendPerm = authorizeAdmin('admin.merchant.suspend');
  router.post(
    '/merchants/:id/suspend',
    suspendPerm,
    byId,
    validate({ body: reasonBody }),
    c.merchants.suspend,
  );
  router.post(
    '/merchants/:id/reinstate',
    suspendPerm,
    byId,
    validate({ body: reasonBody }),
    c.merchants.reinstate,
  );

  // Orders (F14): support cancels any unfinished order, with a reason.
  router.post(
    '/orders/:orderId/cancel',
    authorizeAdmin('admin.order.cancel'),
    validate({ params: orderParams, body: adminCancelBody }),
    c.orders.cancelByAdmin,
  );

  return router;
}

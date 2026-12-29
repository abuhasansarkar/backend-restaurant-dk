import type { Redis } from 'ioredis';
import express, { Router, type RequestHandler } from 'express';
import type { createAdminMerchantsController } from '../controllers/admin-merchants.controller.js';
import type { MediaController } from '../controllers/media.controller.js';
import { mediaParams, platformPresignBody } from '../validators/media.validators.js';
import type { AdminOpsController } from '../controllers/admin-ops.controller.js';
import * as av from '../validators/admin.validators.js';
import type { createAuditController } from '../controllers/audit.controller.js';
import type { Dac7Controller } from '../controllers/dac7.controller.js';
import type { OutboxController } from '../controllers/outbox.controller.js';
import type { AdminMonitoringController } from '../controllers/admin-monitoring.controller.js';
import type { MenuController } from '../controllers/menu.controller.js';
import type { NotificationController } from '../controllers/notification.controller.js';
import {
  previewTemplateBody,
  saveTemplateBody,
  templateParams,
} from '../validators/notification.validators.js';
import type { OrderController } from '../controllers/order.controller.js';
import type { OnlinePaymentController } from '../controllers/online-payment.controller.js';
import { adminRefundBody } from '../validators/online-payment.validators.js';
import type { ReviewController } from '../controllers/review.controller.js';
import * as revV from '../validators/review.validators.js';
import { adminCancelBody, orderParams } from '../validators/order.validators.js';
import { MENU_LIMITS } from '../config/menu.js';
import { importQuery as menuImportQuery } from '../validators/menu.validators.js';
import { authorizeAdmin } from '../middlewares/tenant.js';
import { rateLimit } from '../middlewares/rateLimit.js';
import { validate } from '../middlewares/validate.js';
import { STEP_UP_RATE_LIMIT } from '../config/admin.js';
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
  redis: Redis;
  audit: ReturnType<typeof createAuditController>;
  merchants: ReturnType<typeof createAdminMerchantsController>;
  menu: MenuController;
  orders: OrderController;
  notifications: NotificationController;
  ops: AdminOpsController;
  media: MediaController;
  presignLimit: RequestHandler;
  reviews: ReviewController;
  onlinePayments: OnlinePaymentController;
  dac7: Dac7Controller;
  outbox: OutboxController;
  monitoring: AdminMonitoringController;
}): Router {
  const router = Router();
  const { ops } = c;
  const byIdParam = validate({ params: av.adminIdParams });

  // Dashboard and search (F21): every admin; search sections follow the admin's permissions.
  const dashboard = authorizeAdmin('admin.dashboard.read');
  router.get('/metrics/push', dashboard, c.notifications.pushMetrics);
  router.get('/metrics/worker', dashboard, async (_req, res) => {
    const data = await c.redis.get('health:worker');
    res
      .set('Cache-Control', 'no-store')
      .json({ online: !!data, metrics: data ? JSON.parse(data) : null });
  });
  router.get('/metrics/live', dashboard, ops.metrics);
  router.get('/search', dashboard, validate({ query: av.searchQuery }), ops.search);

  // Merchants and restaurants (read)
  const merchantRead = authorizeAdmin('admin.merchant.read');
  router.get('/merchants', merchantRead, validate({ query: av.merchantListQuery }), ops.merchants);
  router.get('/merchants/:id', merchantRead, byIdParam, ops.merchant);
  router.get(
    '/restaurants',
    merchantRead,
    validate({ query: av.restaurantListQuery }),
    ops.restaurants,
  );
  router.get('/restaurants/:id', merchantRead, byIdParam, ops.restaurant);

  // Checkouts: search and the full timeline
  const orderRead = authorizeAdmin('admin.order.read');
  router.get('/checkouts', orderRead, validate({ query: av.checkoutsQuery }), ops.checkouts);
  router.get('/checkouts/:id', orderRead, byIdParam, ops.checkout);

  // Customers
  const customerRead = authorizeAdmin('admin.customer.read');
  const customerBlock = authorizeAdmin('admin.customer.block');
  router.get('/customers', customerRead, validate({ query: av.pagedSearchQuery }), ops.customers);
  router.get('/customers/:id', customerRead, byIdParam, ops.customer);
  router.post(
    '/customers/:id/block',
    customerBlock,
    byIdParam,
    validate({ body: av.blockBody }),
    ops.block,
  );
  router.post(
    '/customers/:id/unblock',
    customerBlock,
    byIdParam,
    validate({ body: av.adminReasonBody }),
    ops.unblock,
  );

  // Complaints
  const complaintsPerm = authorizeAdmin('admin.complaint.manage');
  router.get(
    '/complaints',
    complaintsPerm,
    validate({ query: av.complaintListQuery }),
    ops.complaints,
  );
  router.post(
    '/complaints',
    complaintsPerm,
    validate({ body: av.createComplaintBody }),
    ops.createComplaint,
  );
  router.get('/complaints/:id', complaintsPerm, byIdParam, ops.complaint);
  router.get(
    '/complaints/:id/photos/:photoId',
    complaintsPerm,
    validate({ params: av.complaintPhotoParams, query: av.complaintPhotoQuery }),
    ops.complaintPhoto,
  );
  router.patch(
    '/complaints/:id',
    complaintsPerm,
    byIdParam,
    validate({ body: av.updateComplaintBody }),
    ops.updateComplaint,
  );
  router.post(
    '/complaints/:id/messages',
    complaintsPerm,
    byIdParam,
    validate({ body: av.complaintMessageBody }),
    ops.addComplaintMessage,
  );

  // Platform catalog and settings (super)
  const superOnly = authorizeAdmin('admin.settings.write');
  const byCode = validate({ params: av.cuisineParams });
  router.get('/cuisines', superOnly, ops.cuisines);
  router.post('/cuisines', superOnly, validate({ body: av.createCuisineBody }), ops.createCuisine);
  router.patch(
    '/cuisines/:code',
    superOnly,
    byCode,
    validate({ body: av.updateCuisineBody }),
    ops.updateCuisine,
  );
  router.delete('/cuisines/:code', superOnly, byCode, ops.deleteCuisine);
  // The platform's own images: uploads for banners, cuisines and the fixed places in the apps.
  const byMediaId = validate({ params: mediaParams });
  router.post(
    '/uploads/presign',
    superOnly,
    c.presignLimit,
    validate({ body: platformPresignBody }),
    c.media.platformPresign,
  );
  router.post('/uploads/:mediaId/complete', superOnly, byMediaId, c.media.platformComplete);
  router.get('/uploads/:mediaId', superOnly, byMediaId, c.media.platformGet);
  router.get('/platform-images', superOnly, ops.platformImages);
  router.put(
    '/platform-images/:slot',
    superOnly,
    validate({ params: av.platformImageParams, body: av.platformImageBody }),
    ops.setPlatformImage,
  );
  router.get('/banners', superOnly, ops.banners);
  router.post('/banners', superOnly, validate({ body: av.createBannerBody }), ops.createBanner);
  router.patch(
    '/banners/:id',
    superOnly,
    byIdParam,
    validate({ body: av.updateBannerBody }),
    ops.updateBanner,
  );
  router.delete('/banners/:id', superOnly, byIdParam, ops.deleteBanner);
  router.get('/service-areas', superOnly, ops.serviceAreas);
  router.post('/service-areas', superOnly, validate({ body: av.createAreaBody }), ops.createArea);
  router.patch(
    '/service-areas/:id',
    superOnly,
    byIdParam,
    validate({ body: av.updateAreaBody }),
    ops.updateArea,
  );
  router.delete('/service-areas/:id', superOnly, byIdParam, ops.deleteArea);
  router.get('/settings', superOnly, ops.settings);
  router.put(
    '/settings/:key',
    superOnly,
    validate({ params: av.settingParams, body: av.saveSettingBody }),
    ops.saveSetting,
  );

  // Admin accounts (super). New admins are invited by email (SA02); they enrol TOTP themselves.
  const usersPerm = authorizeAdmin('admin.user.manage');
  const byUser = validate({ params: av.adminUserParams });
  const byInvite = validate({ params: av.adminInviteParams });
  router.get('/admin-users', usersPerm, ops.adminUsers);
  router.get('/admin-invites', usersPerm, ops.adminInvites);
  router.post('/admin-invites', usersPerm, validate({ body: av.inviteAdminBody }), ops.inviteAdmin);
  router.post('/admin-invites/:id/resend', usersPerm, byInvite, ops.resendAdminInvite);
  router.post(
    '/admin-invites/:id/revoke',
    usersPerm,
    byInvite,
    validate({ body: av.adminReasonBody }),
    ops.revokeAdminInvite,
  );
  router.patch(
    '/admin-users/:userId',
    usersPerm,
    byUser,
    validate({ body: av.setRoleBody }),
    ops.setAdminRole,
  );
  router.post(
    '/admin-users/:userId/revoke',
    usersPerm,
    byUser,
    validate({ body: av.adminReasonBody }),
    ops.revokeAdmin,
  );

  // "Act as support" sessions
  const supportPerm = authorizeAdmin('admin.support.session');
  router.get(
    '/support-sessions',
    supportPerm,
    validate({ query: av.supportSessionListQuery }),
    ops.supportSessions,
  );
  router.post(
    '/support-sessions',
    supportPerm,
    validate({ body: av.startSupportSessionBody }),
    ops.startSupportSession,
  );
  router.delete('/support-sessions/:id', supportPerm, byIdParam, ops.endSupportSession);

  // Notification templates (F18): built-in texts with admin overrides per channel and language.
  const templatesWrite = authorizeAdmin('admin.settings.write');
  const tpl = validate({ params: templateParams });
  const tplPath = '/notification-templates/:key/:channel/:locale';
  router.get('/notification-templates', templatesWrite, c.notifications.listTemplates);
  router.get(tplPath, templatesWrite, tpl, c.notifications.getTemplate);
  router.put(
    tplPath,
    templatesWrite,
    tpl,
    validate({ body: saveTemplateBody }),
    c.notifications.saveTemplate,
  );
  router.delete(tplPath, templatesWrite, tpl, c.notifications.resetTemplate);
  router.post(
    `${tplPath}/preview`,
    templatesWrite,
    tpl,
    validate({ body: previewTemplateBody }),
    c.notifications.previewTemplate,
  );
  router.post(`${tplPath}/test`, templatesWrite, tpl, c.notifications.testTemplate);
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

  // Online payments (F25): support refunds an online-paid order through the PSP, with a reason.
  router.post(
    '/orders/:orderId/refunds',
    authorizeAdmin('admin.payment.refund'),
    validate({ params: orderParams, body: adminRefundBody }),
    c.onlinePayments.adminRefund,
  );

  // Review moderation (F23): held and reported reviews; publish or hide, always with a reason.
  const moderate = authorizeAdmin('admin.review.moderate');
  const reviewId = validate({ params: revV.reviewParams });
  router.get(
    '/reviews',
    moderate,
    validate({ query: revV.adminReviewsQuery }),
    c.reviews.adminList,
  );
  router.get('/reviews/:id', moderate, reviewId, c.reviews.adminGet);
  router.post(
    '/reviews/:id/publish',
    moderate,
    validate({ params: revV.reviewParams, body: revV.moderationBody }),
    c.reviews.publish,
  );
  router.post(
    '/reviews/:id/hide',
    moderate,
    validate({ params: revV.reviewParams, body: revV.moderationBody }),
    c.reviews.hide,
  );

  // DAC7 (F29): the yearly seller file. Super only, plus a fresh TOTP code in x-totp-code.
  router.get(
    '/exports/dac7',
    authorizeAdmin('admin.export.dac7'),
    rateLimit(c.redis, {
      keyPrefix: 'admin:step-up',
      ...STEP_UP_RATE_LIMIT,
      failOpen: false,
      key: (req) => req.auth!.userId,
    }),
    validate({ query: av.dac7ExportQuery }),
    c.dac7.export,
  );

  // Platform-wide lists: terminals (AD12), online payments (SA08), statements (SA09).
  router.get(
    '/pos-devices',
    authorizeAdmin('admin.merchant.read'),
    validate({ query: av.adminPosDevicesQuery }),
    c.monitoring.posDevices,
  );
  const paymentRead = authorizeAdmin('admin.payment.read');
  router.get(
    '/payments/sessions',
    paymentRead,
    validate({ query: av.adminPaymentSessionsQuery }),
    c.monitoring.paymentSessions,
  );
  router.get(
    '/payments/accounts',
    paymentRead,
    validate({ query: av.adminPaymentAccountsQuery }),
    c.monitoring.paymentAccounts,
  );
  router.get(
    '/statements',
    authorizeAdmin('admin.statement.read'),
    validate({ query: av.adminStatementsQuery }),
    c.monitoring.statements,
  );

  // Outbox (F30 A): dead and waiting events; a replay needs a reason (audited).
  const outboxPerm = authorizeAdmin('admin.outbox.replay');
  router.get('/outbox', outboxPerm, validate({ query: av.outboxListQuery }), c.outbox.list);
  router.post(
    '/outbox/:id/replay',
    outboxPerm,
    validate({ params: av.outboxParams, body: av.adminReasonBody }),
    c.outbox.replay,
  );

  return router;
}

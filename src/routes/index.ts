import { mobileTransport, mobileRoutes } from './mobile.routes.js';
import express, { Router } from 'express';
import type { AppDeps } from '../app-deps.js';
import { createAddressController } from '../controllers/address.controller.js';
import { createAuditController } from '../controllers/audit.controller.js';
import { createAdminMerchantsController } from '../controllers/admin-merchants.controller.js';
import { createAuthController } from '../controllers/auth.controller.js';
import { createOAuthController } from '../controllers/oauth.controller.js';
import { createProfileService } from '../services/profile.service.js';
import { createMediaController } from '../controllers/media.controller.js';
import { createMenuController } from '../controllers/menu.controller.js';
import { createZoneController } from '../controllers/zone.controller.js';
import { createComboController } from '../controllers/combo.controller.js';
import { createCouponController } from '../controllers/coupon.controller.js';
import { createOfferController } from '../controllers/offer.controller.js';
import { createComboService } from '../services/combo.service.js';
import { createCouponService } from '../services/coupon.service.js';
import { createOfferService } from '../services/offer.service.js';
import * as comboV from '../validators/combo.validators.js';
import * as couponV from '../validators/coupon.validators.js';
import * as offerV from '../validators/offer.validators.js';
import { createCartController } from '../controllers/cart.controller.js';
import { createDiscoveryController } from '../controllers/discovery.controller.js';
import { createMerchantController } from '../controllers/merchant.controller.js';
import { createOnboardingController } from '../controllers/onboarding.controller.js';
import { createRestaurantController } from '../controllers/restaurant.controller.js';
import { authenticate, endedAdminSessions } from '../middlewares/authenticate.js';
import { MENU_LIMITS } from '../config/menu.js';
import { csrfProtection } from '../middlewares/csrf.js';
import { rateLimit } from '../middlewares/rateLimit.js';
import { validate } from '../middlewares/validate.js';
import { createAccessService } from '../services/access.service.js';
import { createAddressService } from '../services/address.service.js';
import { createCustomerAddressService } from '../services/customer-address.service.js';
import { createAdminMerchantsService } from '../services/admin-merchants.service.js';
import { createAuthService } from '../services/auth.service.js';
import { createMediaService } from '../services/media.service.js';
import { createMembershipService } from '../services/membership.service.js';
import { createMenuImportService } from '../services/menu-import.service.js';
import { createPublicMenuService } from '../services/menu-public.service.js';
import { createMenuService } from '../services/menu.service.js';
import { createZoneService } from '../services/zone.service.js';
import { createCartService } from '../services/cart.service.js';
import { cartRoutes } from './cart.routes.js';
import { checkoutRoutes } from './checkout.routes.js';
import { complaintRoutes } from './complaint.routes.js';
import { createAdminMonitoringController } from '../controllers/admin-monitoring.controller.js';
import { createAdminMonitoringService } from '../services/admin-monitoring.service.js';
import { orderingOpen } from '../middlewares/maintenance.js';
import {
  AGE_RESTRICTED_SETTING,
  APP_BUILD_SETTINGS,
  MAINTENANCE_SETTING,
} from '../config/settings.js';
import { loadSettings } from '../services/settings.service.js';
import { createCustomerComplaintController } from '../controllers/customer-complaint.controller.js';
import { createCheckoutController } from '../controllers/checkout.controller.js';
import { createCheckoutService } from '../services/checkout.service.js';
import { createIdempotencyService } from '../services/idempotency.service.js';
import { CHECKOUT_RATE_LIMIT } from '../config/checkout.js';
import { createOrderController } from '../controllers/order.controller.js';
import { createOrderService } from '../services/order.service.js';
import * as ov from '../validators/order.validators.js';
import * as kv from '../validators/kitchen.validators.js';
import { createKitchenController } from '../controllers/kitchen.controller.js';
import { createOrderChangeService } from '../services/order-change.service.js';
import { requireAuth } from '../middlewares/authenticate.js';
import { ORDER_MESSAGE_RATE_LIMIT } from '../config/messages.js';
import { GROUP_JOIN_RATE_LIMIT } from '../config/group-orders.js';
import { createLoyaltyController } from '../controllers/loyalty.controller.js';
import { createLoyaltyService } from '../services/loyalty.service.js';
import { loyaltyProgramBody } from '../validators/loyalty.validators.js';
import { createOrderMessageController } from '../controllers/order-message.controller.js';
import { createOrderMessageService } from '../services/order-message.service.js';
import { orderMessageBody } from '../validators/message.validators.js';
import { orderMessageRoutes } from './order-message.routes.js';
import { createGroupOrderController } from '../controllers/group-order.controller.js';
import { createGroupOrderService } from '../services/group-order.service.js';
import { groupOrderRoutes } from './group-order.routes.js';
import { createKitchenService } from '../services/kitchen.service.js';
import * as rv from '../validators/report.validators.js';
import { createReportController } from '../controllers/report.controller.js';
import { createReportService } from '../services/report.service.js';
import { createDiscoveryService } from '../services/discovery.service.js';
import { createOnboardingService } from '../services/onboarding.service.js';
import { createOtpService } from '../services/otp.service.js';
import { createPrivacyService } from '../services/privacy.service.js';
import { createPrivacyController } from '../controllers/privacy.controller.js';
import { privacyRoutes } from './privacy.routes.js';
import { createReviewService } from '../services/review.service.js';
import { createReviewController } from '../controllers/review.controller.js';
import * as revV from '../validators/review.validators.js';
import { reviewRoutes } from './review.routes.js';
import { createTerminalService } from '../services/terminal.service.js';
import { createTerminalController } from '../controllers/terminal.controller.js';
import { createOnlinePaymentController } from '../controllers/online-payment.controller.js';
import { createOnlinePaymentService } from '../services/online-payment.service.js';
import * as opv from '../validators/online-payment.validators.js';
import { PAYMENT_WEBHOOK_RATE_LIMIT } from '../config/online-payments.js';
import { checkoutParams } from '../validators/checkout.validators.js';
import * as tv from '../validators/terminal.validators.js';
import { WEBHOOK_RATE_LIMIT } from '../config/pos.js';
import { createRestaurantProfileService } from '../services/restaurant-profile.service.js';
import { createRestaurantSetupService } from '../services/restaurant-setup.service.js';
import { createTokenService } from '../services/token.service.js';
import { merchantActivityQuery } from '../validators/audit.validators.js';
import { mediaParams, presignBody } from '../validators/media.validators.js';
import * as mv from '../validators/menu.validators.js';
import * as zv from '../validators/zone.validators.js';
import {
  applyBody,
  createRestaurantBody,
  cvrParams,
  posClaimBody,
} from '../validators/onboarding.validators.js';
import {
  openingHoursBody,
  pauseBody,
  prepTimeBody,
  specialHoursBody,
  specialHoursParams,
  updateRestaurantBody,
} from '../validators/restaurant.validators.js';
import { addressRoutes, savedAddressRoutes } from './address.routes.js';
import { adminRoutes } from './admin.routes.js';
import { createDac7Controller } from '../controllers/dac7.controller.js';
import { createOutboxController } from '../controllers/outbox.controller.js';
import { createOutboxAdminService } from '../services/outbox.service.js';
import { createDac7Service } from '../services/dac7.service.js';
import { createStepUpService } from '../services/step-up.service.js';
import { createAdminOpsController } from '../controllers/admin-ops.controller.js';
import { adminIpAllowlist } from '../middlewares/adminAccess.js';
import { ADMIN_INVITE_RATE_LIMIT, ADMIN_RATE_LIMIT } from '../config/admin.js';
import { createAdminCatalogService } from '../services/admin-catalog.service.js';
import { createAdminOpsService } from '../services/admin-ops.service.js';
import { createAdminUsersService } from '../services/admin-users.service.js';
import { createComplaintService } from '../services/complaint.service.js';
import { createSettingsAdminService } from '../services/settings.service.js';
import { createSupportSessionService } from '../services/support-session.service.js';
import * as adminV from '../validators/admin.validators.js';
import { authRoutes, oauthRoutes, meRoutes, staffAuthRoutes } from './auth.routes.js';
import { deliveryRoutes } from './delivery.routes.js';
import { createDeliveryController } from '../controllers/delivery.controller.js';
import { createDeliveryService } from '../services/delivery.service.js';
import * as dlv from '../validators/delivery.validators.js';
import { createPaymentController } from '../controllers/payment.controller.js';
import { createPaymentService } from '../services/payment.service.js';
import * as pv from '../validators/payment.validators.js';
import { createStaffController } from '../controllers/staff.controller.js';
import { createStaffService } from '../services/staff.service.js';
import { INVITE_RATE_LIMIT } from '../config/staff.js';
import * as sv from '../validators/staff.validators.js';
import { createNotificationController } from '../controllers/notification.controller.js';
import {
  createNotificationService,
  createNotifier,
  createTemplateAdminService,
} from '../services/notification.service.js';
import { meNotificationRoutes } from './notification.routes.js';
import { docsRoutes } from './docs.routes.js';
import { merchantRoutes } from './merchant/merchant.routes.js';
import { publicRoutes } from './public.routes.js';

/** Everything under /api/v1. Each feature mounts its router here. */
export function apiRoutes(deps: AppDeps): Router {
  const router = Router();
  const { config } = deps;

  // Services (created once per app)
  const tokens = createTokenService(config.auth.accessTokenSecret);
  const authService = createAuthService({
    db: deps.db,
    config: config.auth,
    tokens,
    breachChecker: deps.breachChecker,
  });
  const otpService = createOtpService({
    db: deps.db,
    redis: deps.redis,
    sms: deps.sms,
    config: config.auth,
  });
  const access = createAccessService({ db: deps.db, redis: deps.redis });
  const authController = createAuthController({
    config: config.auth,
    authService,
    otpService,
    tokens,
    access,
    profile: createProfileService({ db: deps.db, config: config.auth }),
  });
  const oauthController = createOAuthController({
    config: config.auth,
    authService,
    tokens,
    redis: deps.redis,
    ...(deps.google ? { google: deps.google } : {}),
    ...(deps.apple ? { apple: deps.apple } : {}),
  });
  const merchantController = createMerchantController();
  // Notifications (F18). Events are sent by the worker; the API only sends admin test messages,
  // inline (no queue) and without sockets.
  const notificationController = createNotificationController({
    db: deps.db,
    notifications: createNotificationService({ db: deps.db }),
    templates: createTemplateAdminService({
      db: deps.db,
      notifier: createNotifier({
        db: deps.db,
        mailer: deps.mailer,
        sms: deps.sms,
        push: deps.push,
        realtime: null,
        legalFooter: config.emailLegalFooter,
      }),
    }),
    vapidPublicKey: deps.push.publicKey,
    legalFooter: config.emailLegalFooter,
  });
  const auditController = createAuditController({ db: deps.db });
  const memberships = createMembershipService({ db: deps.db, access });
  const onboarding = createOnboardingService({
    db: deps.db,
    cvr: deps.cvr,
    access,
    memberships,
    config: config.auth,
  });
  const restaurantSetup = createRestaurantSetupService({ db: deps.db, access });
  const discoveryService = createDiscoveryService({ db: deps.db });
  const discoveryController = createDiscoveryController({
    discovery: discoveryService,
    publicUrl: (key: string) => deps.storage.publicUrl(key),
  });
  const restaurantController = createRestaurantController({
    profile: createRestaurantProfileService({ db: deps.db, access }),
    discovery: discoveryService,
    loyalty: createLoyaltyService({ db: deps.db }),
    publicUrl: (key: string) => deps.storage.publicUrl(key),
  });
  const onboardingController = createOnboardingController({
    db: deps.db,
    onboarding,
    restaurantSetup,
  });
  const adminOpsController = createAdminOpsController({
    db: deps.db,
    ops: createAdminOpsService({ db: deps.db }),
    complaints: createComplaintService({ db: deps.db, storage: deps.storage }),
    catalog: createAdminCatalogService({ db: deps.db }),
    publicUrl: (key: string) => deps.storage.publicUrl(key),
    settings: createSettingsAdminService({ db: deps.db }),
    adminUsers: createAdminUsersService({
      db: deps.db,
      encryptionKey: config.auth.encryptionKey,
      breachChecker: deps.breachChecker,
    }),
    support: createSupportSessionService({ db: deps.db }),
  });
  const adminMerchantsController = createAdminMerchantsController({
    db: deps.db,
    admin: createAdminMerchantsService({ db: deps.db, access, memberships }),
  });
  const mediaController = createMediaController({
    media: createMediaService({ db: deps.db, storage: deps.storage }),
    storage: deps.storage,
  });
  const publicUrl = (key: string) => deps.storage.publicUrl(key);
  const menuService = createMenuService({ db: deps.db, redis: deps.redis });
  const menuController = createMenuController({
    db: deps.db,
    menu: menuService,
    imports: createMenuImportService({ db: deps.db, menu: menuService }),
    publicMenu: createPublicMenuService({ db: deps.db, redis: deps.redis, publicUrl }),
    publicUrl,
  });
  const zoneController = createZoneController({ zones: createZoneService({ db: deps.db }) });
  const comboController = createComboController({
    combos: createComboService({ db: deps.db, redis: deps.redis }),
    publicUrl,
  });
  const couponController = createCouponController({
    coupons: createCouponService({ db: deps.db }),
  });
  const offerController = createOfferController({
    offers: createOfferService({ db: deps.db, redis: deps.redis }),
  });
  const addressService = createAddressService({
    db: deps.db,
    redis: deps.redis,
    provider: deps.address,
  });
  const cartService = createCartService({ db: deps.db, addresses: addressService });
  const cartController = createCartController({
    carts: cartService,
    config: config.auth,
    publicUrl,
  });
  const terminalController = createTerminalController(
    createTerminalService({
      db: deps.db,
      providers: deps.pos,
      encryptionKey: config.auth.encryptionKey,
    }),
  );
  const reviewController = createReviewController({
    reviews: createReviewService({ db: deps.db }),
    carts: cartService,
    publicUrl,
  });
  const idempotency = createIdempotencyService({ db: deps.db, faults: deps.faults });
  const checkoutService = createCheckoutService({ db: deps.db, paymentProviders: deps.payments });
  const onlinePayments = createOnlinePaymentService({
    db: deps.db,
    providers: deps.payments,
    appPublicUrl: config.auth.appPublicUrl,
  });
  const onlinePaymentController = createOnlinePaymentController({
    online: onlinePayments,
    checkouts: checkoutService,
  });
  const checkoutController = createCheckoutController({
    checkouts: checkoutService,
    idempotency,
    online: onlinePayments,
  });
  const orderService = createOrderService({ db: deps.db });
  const orderController = createOrderController({
    orders: orderService,
    changes: createOrderChangeService({ db: deps.db, orders: orderService }),
    idempotency,
  });
  const loyaltyService = createLoyaltyService({ db: deps.db });
  const loyaltyController = createLoyaltyController({ loyalty: loyaltyService });
  const orderMessageController = createOrderMessageController({
    messages: createOrderMessageService({ db: deps.db }),
  });
  const groupOrderController = createGroupOrderController({
    groups: createGroupOrderService({ db: deps.db, carts: cartService }),
    ownerOf: cartController.ownerOf,
    sendCart: cartController.send,
  });
  // F38: per person, whichever side they write from.
  const messageLimit = rateLimit(deps.redis, {
    keyPrefix: 'order:message',
    ...ORDER_MESSAGE_RATE_LIMIT,
    key: (req) =>
      req.auth
        ? `u:${req.auth.userId}`
        : req.guest
          ? `p:${req.guest.phone}`
          : (req.ip ?? 'unknown'),
  });
  const groupJoinLimit = rateLimit(deps.redis, {
    keyPrefix: 'group:join',
    ...GROUP_JOIN_RATE_LIMIT,
  });
  const kitchenController = createKitchenController({
    kitchen: createKitchenService({ db: deps.db, orders: orderService }),
  });
  const reportController = createReportController({
    reports: createReportService({ db: deps.db }),
  });
  const paymentController = createPaymentController({
    payments: createPaymentService({ db: deps.db, online: onlinePayments }),
    orders: orderService,
    idempotency,
  });
  const deliveryController = createDeliveryController({
    redis: deps.redis,
    delivery: createDeliveryService({ db: deps.db, access }),
    orders: orderService,
    idempotency,
  });
  const staffController = createStaffController({
    staff: createStaffService({ db: deps.db, access, memberships, auth: authService }),
    memberships,
    access,
    config: config.auth,
  });
  // F15 §8: 20 invites (new or resent) per merchant per hour. Runs after tenantScope.
  const inviteLimit = rateLimit(deps.redis, {
    keyPrefix: 'staff:invite',
    ...INVITE_RATE_LIMIT,
    key: (req) => req.tenant?.merchantId ?? req.auth?.userId ?? req.ip ?? 'unknown',
  });
  // F13 §8: 10 attempts per 10 minutes per customer / verified phone / IP.
  const checkoutLimit = rateLimit(deps.redis, {
    keyPrefix: 'checkout:place',
    ...CHECKOUT_RATE_LIMIT,
    key: (req) =>
      req.auth
        ? `u:${req.auth.userId}`
        : req.guest
          ? `p:${req.guest.phone}`
          : (req.ip ?? 'unknown'),
  });
  const addressController = createAddressController({
    addresses: addressService,
    saved: createCustomerAddressService({ db: deps.db, addresses: addressService }),
  });
  const presignLimit = rateLimit(deps.redis, {
    keyPrefix: 'merchant:upload-presign',
    points: 30,
    durationSeconds: 60,
    key: (req) => req.auth?.userId ?? req.ip ?? 'unknown',
  });
  // CVR lookups are rate-limited per user to prevent scraping (F05 §8).
  const cvrLookupLimit = rateLimit(deps.redis, {
    keyPrefix: 'merchant:cvr-lookup',
    points: 10,
    durationSeconds: 60,
    failOpen: false,
    key: (req) => req.auth?.userId ?? req.ip ?? 'unknown',
  });

  router.use(
    rateLimit(deps.redis, {
      keyPrefix: 'api',
      points: config.rateLimit.points,
      durationSeconds: config.rateLimit.durationSeconds,
    }),
  );
  router.use(csrfProtection(config.auth));
  router.use(mobileTransport);
  router.use(authenticate(tokens));
  router.use(mobileRoutes(deps, authController, oauthController, access));
  router.use(endedAdminSessions(deps.db));

  if (config.apiDocsEnabled) {
    router.use(docsRoutes());
  }

  router.use('/auth', authRoutes(deps, authController));
  router.use('/auth', oauthRoutes(deps, oauthController));
  router.use('/auth', staffAuthRoutes(deps, staffController));
  router.use('/me', meRoutes(deps, authController));
  router.use('/me/addresses', savedAddressRoutes(addressController));
  router.use('/me', meNotificationRoutes(notificationController));
  router.get('/me/rewards', requireAuth, loyaltyController.mine);
  router.use(
    '/me',
    privacyRoutes(
      createPrivacyController(
        createPrivacyService({
          db: deps.db,
          otp: otpService,
          encryptionKey: config.auth.encryptionKey,
        }),
        config.auth,
      ),
      deps.redis,
    ),
  );
  router.get('/push/public-key', notificationController.publicKey);
  router.use(addressRoutes(addressController, deps.redis));
  router.use('/cart', cartRoutes(cartController));
  router.use(groupOrderRoutes(groupOrderController, groupJoinLimit));
  router.use(orderMessageRoutes(orderMessageController, messageLimit));
  router.use('/delivery', deliveryRoutes(access, deliveryController));
  router.use(
    checkoutRoutes(checkoutController, orderController, checkoutLimit, orderingOpen(deps.db)),
  );
  // SA03: what the customer apps need to know before ordering (cached like the settings, 15 s).
  router.get('/status', async (_req, res, next) => {
    try {
      const s = await loadSettings(deps.db);
      res.set('Cache-Control', 'public, max-age=15');
      const app = (platform: 'android' | 'ios') => ({
        minBuild: s[APP_BUILD_SETTINGS[platform].min],
        latestBuild: s[APP_BUILD_SETTINGS[platform].latest],
        storeUrl: config.storeUrls?.[platform] ?? null,
      });
      res.json({
        maintenance: s[MAINTENANCE_SETTING] === 1,
        ageRestrictedOrdering: s[AGE_RESTRICTED_SETTING] === 1,
        app: { android: app('android'), ios: app('ios') },
      });
    } catch (err) {
      next(err);
    }
  });
  router.use(
    complaintRoutes(
      createCustomerComplaintController({
        complaints: createComplaintService({ db: deps.db, storage: deps.storage }),
      }),
      deps.redis,
    ),
  );
  router.use(
    '/merchant',
    merchantRoutes(access, {
      'onboarding.cvrLookup': [
        cvrLookupLimit,
        validate({ params: cvrParams }),
        onboardingController.cvrLookup,
      ],
      'onboarding.apply': [validate({ body: applyBody }), onboardingController.apply],
      'onboarding.myApplication': onboardingController.myApplication,
      'pos.list': onboardingController.listPos,
      'pos.claim': [validate({ body: posClaimBody }), onboardingController.claimPos],
      'pos.connect': [
        validate({ params: tv.posDeviceParams, body: tv.connectBody }),
        terminalController.connect,
      ],
      'terminalTx.list': [validate({ query: tv.terminalTxQuery }), terminalController.list],
      'terminalTx.match': [
        validate({ params: tv.terminalTxParams, body: tv.matchBody }),
        terminalController.match,
      ],
      'terminalTx.unmatch': [validate({ params: tv.terminalTxParams }), terminalController.unmatch],
      'restaurant.create': [
        validate({ body: createRestaurantBody }),
        onboardingController.createRestaurant,
      ],
      'restaurant.goLiveCheck': onboardingController.goLiveCheck,
      'restaurant.goLive': onboardingController.goLive,
      'merchant.me': merchantController.me,
      'restaurant.get': restaurantController.get,
      'restaurant.update': [validate({ body: updateRestaurantBody }), restaurantController.update],
      'hours.get': restaurantController.getHours,
      'hours.put': [validate({ body: openingHoursBody }), restaurantController.putHours],
      'special.list': restaurantController.listSpecial,
      'special.create': [validate({ body: specialHoursBody }), restaurantController.createSpecial],
      'special.delete': [
        validate({ params: specialHoursParams }),
        restaurantController.deleteSpecial,
      ],
      'restaurant.pause': [validate({ body: pauseBody }), restaurantController.pause],
      'restaurant.resume': restaurantController.resume,
      'restaurant.prepTime': [validate({ body: prepTimeBody }), restaurantController.prepTime],
      'media.presign': [presignLimit, validate({ body: presignBody }), mediaController.presign],
      'media.complete': [validate({ params: mediaParams }), mediaController.complete],
      'media.get': [validate({ params: mediaParams }), mediaController.get],
      'menu.get': menuController.get,
      'menu.category.create': [
        validate({ body: mv.createCategoryBody }),
        menuController.createCategory,
      ],
      'menu.category.order': [validate({ body: mv.orderBody }), menuController.orderCategories],
      'menu.category.update': [
        validate({ params: mv.categoryParams, body: mv.updateCategoryBody }),
        menuController.updateCategory,
      ],
      'menu.category.delete': [
        validate({ params: mv.categoryParams }),
        menuController.deleteCategory,
      ],
      'menu.item.order': [
        validate({ params: mv.categoryParams, body: mv.orderBody }),
        menuController.orderItems,
      ],
      'menu.item.create': [validate({ body: mv.createItemBody }), menuController.createItem],
      'menu.item.update': [
        validate({ params: mv.itemParams, body: mv.updateItemBody }),
        menuController.updateItem,
      ],
      'menu.item.delete': [validate({ params: mv.itemParams }), menuController.deleteItem],
      'menu.item.groups': [
        validate({ params: mv.itemParams, body: mv.itemGroupsBody }),
        menuController.setItemGroups,
      ],
      'menu.item.allergens': [
        validate({ params: mv.itemParams, body: mv.allergensBody }),
        menuController.setAllergens,
      ],
      'menu.item.availability': [
        validate({ params: mv.itemParams, body: mv.availabilityBody }),
        menuController.setItemAvailability,
      ],
      'menu.variant.create': [
        validate({ params: mv.itemParams, body: mv.createVariantBody }),
        menuController.createVariant,
      ],
      'menu.variant.update': [
        validate({ params: mv.variantParams, body: mv.updateVariantBody }),
        menuController.updateVariant,
      ],
      'menu.variant.delete': [validate({ params: mv.variantParams }), menuController.deleteVariant],
      'menu.group.create': [validate({ body: mv.createGroupBody }), menuController.createGroup],
      'menu.group.update': [
        validate({ params: mv.groupParams, body: mv.updateGroupBody }),
        menuController.updateGroup,
      ],
      'menu.group.delete': [validate({ params: mv.groupParams }), menuController.deleteGroup],
      'menu.option.create': [
        validate({ params: mv.groupParams, body: mv.createOptionBody }),
        menuController.createOption,
      ],
      'menu.option.update': [
        validate({ params: mv.optionParams, body: mv.updateOptionBody }),
        menuController.updateOption,
      ],
      'menu.option.delete': [validate({ params: mv.optionParams }), menuController.deleteOption],
      'menu.option.availability': [
        validate({ params: mv.optionOnlyParams, body: mv.optionAvailabilityBody }),
        menuController.setOptionAvailability,
      ],
      'menu.import': [
        express.text({ type: 'text/csv', limit: MENU_LIMITS.importBytes }),
        validate({ query: mv.importQuery }),
        menuController.importMenu,
      ],
      'zone.list': zoneController.list,
      'zone.create': [validate({ body: zv.createZoneBody }), zoneController.create],
      'zone.testPoint': [validate({ body: zv.testPointBody }), zoneController.testPoint],
      'zone.update': [
        validate({ params: zv.zoneParams, body: zv.updateZoneBody }),
        zoneController.update,
      ],
      'zone.delete': [validate({ params: zv.zoneParams }), zoneController.remove],
      'zone.activate': [validate({ params: zv.zoneParams }), zoneController.activate],
      'zone.deactivate': [validate({ params: zv.zoneParams }), zoneController.deactivate],
      'loyalty.get': loyaltyController.get,
      'loyalty.save': [validate({ body: loyaltyProgramBody }), loyaltyController.save],
      'coupon.list': couponController.list,
      'coupon.create': [validate({ body: couponV.createCouponBody }), couponController.create],
      'coupon.get': [validate({ params: couponV.couponParams }), couponController.get],
      'coupon.update': [
        validate({ params: couponV.couponParams, body: couponV.updateCouponBody }),
        couponController.update,
      ],
      'coupon.activate': [validate({ params: couponV.couponParams }), couponController.activate],
      'coupon.deactivate': [
        validate({ params: couponV.couponParams }),
        couponController.deactivate,
      ],
      'coupon.delete': [validate({ params: couponV.couponParams }), couponController.remove],
      'offer.list': offerController.list,
      'offer.create': [validate({ body: offerV.createOfferBody }), offerController.create],
      'offer.preview': [validate({ body: offerV.previewOfferBody }), offerController.preview],
      'offer.get': [validate({ params: offerV.offerParams }), offerController.get],
      'offer.update': [
        validate({ params: offerV.offerParams, body: offerV.updateOfferBody }),
        offerController.update,
      ],
      'offer.pause': [validate({ params: offerV.offerParams }), offerController.pause],
      'offer.resume': [validate({ params: offerV.offerParams }), offerController.resume],
      'offer.delete': [validate({ params: offerV.offerParams }), offerController.remove],
      'combo.list': comboController.list,
      'combo.create': [validate({ body: comboV.createComboBody }), comboController.create],
      'combo.get': [validate({ params: comboV.comboParams }), comboController.get],
      'combo.update': [
        validate({ params: comboV.comboParams, body: comboV.updateComboBody }),
        comboController.update,
      ],
      'combo.availability': [
        validate({ params: comboV.comboParams, body: comboV.comboAvailabilityBody }),
        comboController.availability,
      ],
      'combo.delete': [validate({ params: comboV.comboParams }), comboController.remove],
      'order.list': [
        validate({ params: ov.restaurantOrdersParams, query: ov.merchantOrdersQuery }),
        orderController.list,
      ],
      'order.get': [validate({ params: ov.merchantOrderParams }), orderController.get],
      'order.accept': [
        validate({ params: ov.merchantOrderParams, body: ov.acceptOrderBody }),
        orderController.accept,
      ],
      'order.reject': [
        validate({ params: ov.merchantOrderParams, body: ov.rejectOrderBody }),
        orderController.reject,
      ],
      'order.status': [
        validate({ params: ov.merchantOrderParams, body: ov.orderStatusBody }),
        orderController.status,
      ],
      'order.change': [
        validate({ params: ov.merchantOrderParams, body: ov.changeOrderBody }),
        orderController.change,
      ],
      'orderMessage.list': [
        validate({ params: ov.merchantOrderParams }),
        orderMessageController.staffList,
      ],
      'orderMessage.send': [
        messageLimit,
        validate({ params: ov.merchantOrderParams, body: orderMessageBody }),
        orderMessageController.staffSend,
      ],
      // Kitchen display (F19)
      'kitchen.queue': [validate({ params: ov.restaurantOrdersParams }), kitchenController.queue],
      'kitchen.ticket': [validate({ params: kv.kitchenOrderParams }), kitchenController.ticket],
      'kitchen.accept': [
        validate({ params: kv.kitchenOrderParams, body: ov.acceptOrderBody }),
        kitchenController.accept,
      ],
      'kitchen.status': [
        validate({ params: kv.kitchenOrderParams, body: kv.kitchenStatusBody }),
        kitchenController.status,
      ],
      'kitchen.itemDone': [validate({ params: kv.kitchenItemParams }), kitchenController.itemDone],
      'kitchen.itemUndone': [
        validate({ params: kv.kitchenItemParams }),
        kitchenController.itemUndone,
      ],
      'kitchen.acknowledge': [
        validate({ params: kv.kitchenOrderParams }),
        kitchenController.acknowledge,
      ],
      'staff.list': [validate({ params: sv.restaurantStaffParams }), staffController.list],
      'staff.invite': [inviteLimit, validate({ body: sv.inviteBody }), staffController.invite],
      'staff.inviteResend': [
        inviteLimit,
        validate({ params: sv.inviteParams }),
        staffController.resendInvite,
      ],
      'staff.inviteRevoke': [validate({ params: sv.inviteParams }), staffController.revokeInvite],
      'staff.roles': [
        validate({ params: sv.membershipParams, body: sv.rolesBody }),
        staffController.setRoles,
      ],
      'staff.deactivate': [validate({ params: sv.membershipParams }), staffController.deactivate],
      'staff.reactivate': [validate({ params: sv.membershipParams }), staffController.reactivate],
      'device.create': [validate({ body: sv.createDeviceBody }), staffController.createDevice],
      'device.pairingCode': [validate({ params: sv.deviceParams }), staffController.newPairingCode],
      'device.rename': [
        validate({ params: sv.deviceParams, body: sv.createDeviceBody }),
        staffController.renameDevice,
      ],
      'device.revoke': [validate({ params: sv.deviceParams }), staffController.revokeDevice],
      'delivery.drivers': [
        validate({ params: dlv.restaurantDriversParams, query: dlv.driversQuery }),
        deliveryController.listDrivers,
      ],
      'delivery.assign': [
        validate({ params: ov.merchantOrderParams, body: dlv.assignBody }),
        deliveryController.assign,
      ],
      'delivery.unassign': [
        validate({ params: ov.merchantOrderParams }),
        deliveryController.unassign,
      ],
      'delivery.retry': [
        validate({ params: ov.merchantOrderParams, body: dlv.resolveBody }),
        deliveryController.retry,
      ],
      'delivery.close': [
        validate({ params: ov.merchantOrderParams, body: dlv.resolveBody }),
        deliveryController.close,
      ],
      'payment.markPaid': [
        validate({ params: ov.merchantOrderParams, body: pv.markPaidBody }),
        paymentController.markPaid,
      ],
      'payment.refund': [
        validate({ params: ov.merchantOrderParams, body: pv.refundBody }),
        paymentController.refund,
      ],
      'payment.shifts': [
        validate({ params: ov.restaurantOrdersParams, query: pv.shiftsQuery }),
        paymentController.listShifts,
      ],
      'payment.shift': [validate({ params: pv.shiftParams }), paymentController.getShift],
      'payment.reconcile': [
        validate({ params: pv.shiftParams, body: pv.reconcileBody }),
        paymentController.reconcile,
      ],
      'payment.adjust': [
        validate({ params: pv.shiftParams, body: pv.adjustmentBody }),
        paymentController.adjust,
      ],
      'payment.summary': [
        validate({ params: ov.restaurantOrdersParams, query: pv.summaryQuery }),
        paymentController.summary,
      ],
      'payment.export': [
        validate({ params: ov.restaurantOrdersParams, query: pv.exportQuery }),
        paymentController.exportCsv,
      ],
      'report.overview': [validate({ query: rv.reportRangeQuery }), reportController.overview],
      'report.summary': [
        validate({ params: ov.restaurantOrdersParams, query: rv.reportSummaryQuery }),
        reportController.summary,
      ],
      'report.items': [
        validate({ params: ov.restaurantOrdersParams, query: rv.reportItemsQuery }),
        reportController.items,
      ],
      'report.fulfilment': [
        validate({ params: ov.restaurantOrdersParams, query: rv.reportRangeQuery }),
        reportController.fulfilment,
      ],
      'report.cancellations': [
        validate({ params: ov.restaurantOrdersParams, query: rv.reportRangeQuery }),
        reportController.cancellations,
      ],
      'report.drivers': [
        validate({ params: ov.restaurantOrdersParams, query: rv.reportRangeQuery }),
        reportController.drivers,
      ],
      'report.ordersCsv': [
        validate({ params: ov.restaurantOrdersParams, query: rv.reportCsvQuery }),
        reportController.ordersCsv,
      ],
      'report.statements': [
        validate({ params: ov.restaurantOrdersParams }),
        reportController.statements,
      ],
      'report.statementPdf': [
        validate({ params: rv.statementParams, query: rv.statementPdfQuery }),
        reportController.statementPdf,
      ],
      'report.statement': [validate({ params: rv.statementParams }), reportController.statement],
      'restaurant.activity': [
        validate({ query: merchantActivityQuery }),
        auditController.restaurantActivity,
      ],
      'merchant.activity': [
        validate({ query: merchantActivityQuery }),
        auditController.merchantActivity,
      ],
      'paymentAccount.get': [onlinePaymentController.account],
      'paymentAccount.onboardingLink': [onlinePaymentController.onboardingLink],
      'review.list': [
        validate({ query: revV.merchantReviewListQuery }),
        reviewController.merchantList,
      ],
      'review.reply': [
        validate({ params: revV.merchantReviewParams, body: revV.replyBody }),
        reviewController.reply,
      ],
    }),
  );
  router.use(reviewRoutes(reviewController, deps.redis));
  // F24: terminal vendor webhooks (raw body, signature checked by the provider's adapter).
  router.post(
    '/webhooks/pos/:provider',
    rateLimit(deps.redis, {
      keyPrefix: 'webhook:pos',
      ...WEBHOOK_RATE_LIMIT,
      key: (req) => `${req.params.provider ?? ''}:${req.ip ?? 'unknown'}`,
    }),
    validate({ params: tv.webhookParams }),
    terminalController.webhook,
  );
  // F25: PSP webhooks (raw body; 400 when the signature or body is invalid, 200 for replays).
  router.post(
    '/webhooks/payments/:provider',
    rateLimit(deps.redis, {
      keyPrefix: 'webhook:payments',
      ...PAYMENT_WEBHOOK_RATE_LIMIT,
      key: (req) => `${req.params.provider ?? ''}:${req.ip ?? 'unknown'}`,
    }),
    validate({ params: opv.paymentWebhookParams }),
    onlinePaymentController.webhook,
  );
  // F25: after the redirect back from the PSP (customer or guest of the checkout).
  router.get(
    '/checkouts/:checkoutId/payment-status',
    validate({ params: checkoutParams }),
    onlinePaymentController.paymentStatus,
  );
  router.use(
    publicRoutes(
      restaurantController,
      menuController,
      zoneController,
      discoveryController,
      deps.redis,
    ),
  );
  // Public: the images super admins chose for the fixed places in the apps.
  router.get('/platform-images', adminOpsController.publicPlatformImages);
  // Public (F21): banners for discovery, and whether the marketplace is open at a postcode.
  router.get(
    '/banners',
    validate({ query: adminV.bannersQuery }),
    adminOpsController.publicBanners,
  );
  router.get(
    '/service-areas/check',
    validate({ query: adminV.serviceAreaCheckQuery }),
    adminOpsController.serviceAreaCheck,
  );
  // SA02: the invitee sets up TOTP and a password with the emailed link (public, token-checked).
  const adminInviteLimit = rateLimit(deps.redis, {
    keyPrefix: 'auth:admin-invite:ip',
    ...ADMIN_INVITE_RATE_LIMIT,
    failOpen: false,
  });
  router.post(
    '/auth/admin-invite/enrol',
    adminIpAllowlist(config.adminIpAllowlist),
    adminInviteLimit,
    validate({ body: adminV.adminInviteTokenBody }),
    adminOpsController.enrolAdminInvite,
  );
  router.post(
    '/auth/admin-invite/accept',
    adminIpAllowlist(config.adminIpAllowlist),
    adminInviteLimit,
    validate({ body: adminV.acceptAdminInviteBody }),
    adminOpsController.acceptAdminInvite,
  );
  router.use(
    '/admin',
    adminIpAllowlist(config.adminIpAllowlist),
    rateLimit(deps.redis, {
      keyPrefix: 'admin',
      ...ADMIN_RATE_LIMIT,
      key: (req) => req.auth?.userId ?? req.ip ?? 'unknown',
    }),
    adminRoutes({
      redis: deps.redis,
      audit: auditController,
      merchants: adminMerchantsController,
      menu: menuController,
      orders: orderController,
      notifications: notificationController,
      ops: adminOpsController,
      media: mediaController,
      presignLimit,
      reviews: reviewController,
      onlinePayments: onlinePaymentController,
      dac7: createDac7Controller({
        dac7: createDac7Service({ db: deps.db, encryptionKey: config.auth.encryptionKey }),
        stepUp: createStepUpService({
          db: deps.db,
          encryptionKey: config.auth.encryptionKey,
          skip: config.auth.skipAdminTotp ?? false,
        }),
      }),
      outbox: createOutboxController({ outbox: createOutboxAdminService({ db: deps.db }) }),
      monitoring: createAdminMonitoringController({
        monitoring: createAdminMonitoringService({ db: deps.db }),
      }),
    }),
  );

  return router;
}

import { Router } from 'express';
import type { AppDeps } from '../app-deps.js';
import { createAuditController } from '../controllers/audit.controller.js';
import { createAdminMerchantsController } from '../controllers/admin-merchants.controller.js';
import { createAuthController } from '../controllers/auth.controller.js';
import { createMerchantController } from '../controllers/merchant.controller.js';
import { createOnboardingController } from '../controllers/onboarding.controller.js';
import { authenticate } from '../middlewares/authenticate.js';
import { csrfProtection } from '../middlewares/csrf.js';
import { rateLimit } from '../middlewares/rateLimit.js';
import { validate } from '../middlewares/validate.js';
import { createAccessService } from '../services/access.service.js';
import { createAdminMerchantsService } from '../services/admin-merchants.service.js';
import { createAuthService } from '../services/auth.service.js';
import { createMembershipService } from '../services/membership.service.js';
import { createOnboardingService } from '../services/onboarding.service.js';
import { createOtpService } from '../services/otp.service.js';
import { createRestaurantSetupService } from '../services/restaurant-setup.service.js';
import { createTokenService } from '../services/token.service.js';
import { merchantActivityQuery } from '../validators/audit.validators.js';
import {
  applyBody,
  createRestaurantBody,
  cvrParams,
  posClaimBody,
} from '../validators/onboarding.validators.js';
import { adminRoutes } from './admin.routes.js';
import { authRoutes, meRoutes } from './auth.routes.js';
import { docsRoutes } from './docs.routes.js';
import { merchantRoutes } from './merchant/merchant.routes.js';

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
  });
  const merchantController = createMerchantController({ db: deps.db });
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
  const onboardingController = createOnboardingController({
    db: deps.db,
    onboarding,
    restaurantSetup,
  });
  const adminMerchantsController = createAdminMerchantsController({
    db: deps.db,
    admin: createAdminMerchantsService({ db: deps.db, access, memberships }),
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
  router.use(authenticate(tokens));

  if (config.apiDocsEnabled) {
    router.use(docsRoutes());
  }

  router.use('/auth', authRoutes(deps, authController));
  router.use('/me', meRoutes(authController));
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
      'restaurant.create': [
        validate({ body: createRestaurantBody }),
        onboardingController.createRestaurant,
      ],
      'restaurant.goLiveCheck': onboardingController.goLiveCheck,
      'restaurant.goLive': onboardingController.goLive,
      'merchant.me': merchantController.me,
      'restaurant.get': merchantController.getRestaurant,
      'restaurant.activity': [
        validate({ query: merchantActivityQuery }),
        auditController.restaurantActivity,
      ],
      'merchant.activity': [
        validate({ query: merchantActivityQuery }),
        auditController.merchantActivity,
      ],
    }),
  );
  router.use(
    '/admin',
    adminRoutes({ audit: auditController, merchants: adminMerchantsController }),
  );

  return router;
}

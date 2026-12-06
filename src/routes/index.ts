import { Router } from 'express';
import type { AppDeps } from '../app-deps.js';
import { createAuditController } from '../controllers/audit.controller.js';
import { createAuthController } from '../controllers/auth.controller.js';
import { createMerchantController } from '../controllers/merchant.controller.js';
import { authenticate } from '../middlewares/authenticate.js';
import { csrfProtection } from '../middlewares/csrf.js';
import { rateLimit } from '../middlewares/rateLimit.js';
import { validate } from '../middlewares/validate.js';
import { createAccessService } from '../services/access.service.js';
import { createAuthService } from '../services/auth.service.js';
import { createOtpService } from '../services/otp.service.js';
import { createTokenService } from '../services/token.service.js';
import { merchantActivityQuery } from '../validators/audit.validators.js';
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
  router.use('/admin', adminRoutes(auditController));

  return router;
}

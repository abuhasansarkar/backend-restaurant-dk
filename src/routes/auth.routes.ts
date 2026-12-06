import { Router, type Request } from 'express';
import type { AppDeps } from '../app-deps.js';
import type { createAuthController } from '../controllers/auth.controller.js';
import { requireAuth } from '../middlewares/authenticate.js';
import { rateLimit } from '../middlewares/rateLimit.js';
import { validate } from '../middlewares/validate.js';
import {
  forgotPasswordBody,
  loginBody,
  otpRequestBody,
  otpVerifyBody,
  registerBody,
  resetPasswordBody,
  tokenBody,
  totpVerifyBody,
} from '../validators/auth.validators.js';

const MIN = 60;
const emailKey = (req: Request) =>
  String((req.body as { email?: unknown } | undefined)?.email ?? '')
    .trim()
    .toLowerCase() || 'none';

export function authRoutes(deps: AppDeps, controller: ReturnType<typeof createAuthController>) {
  const router = Router();
  // Sensitive endpoints fail closed if Redis is down (F02 §8).
  const limit = (
    keyPrefix: string,
    points: number,
    durationSeconds: number,
    key?: (req: Request) => string,
  ) =>
    rateLimit(deps.redis, {
      keyPrefix,
      points,
      durationSeconds,
      failOpen: false,
      ...(key ? { key } : {}),
    });

  router.post(
    '/register',
    limit('auth:register:ip', 10, 60 * MIN),
    validate({ body: registerBody }),
    controller.register,
  );
  router.post(
    '/login',
    limit('auth:login:ip', 30, 15 * MIN),
    limit('auth:login:email', 10, 15 * MIN, emailKey),
    validate({ body: loginBody }),
    controller.login,
  );
  router.post(
    '/admin/totp/verify',
    limit('auth:totp:ip', 10, 15 * MIN),
    validate({ body: totpVerifyBody }),
    controller.verifyTotp,
  );
  router.post('/refresh', limit('auth:refresh:ip', 120, 15 * MIN), controller.refresh);
  router.post('/logout', controller.logout);
  router.post('/logout-all', requireAuth, controller.logoutAll);
  router.post(
    '/verify-email',
    limit('auth:verify-email:ip', 20, 15 * MIN),
    validate({ body: tokenBody }),
    controller.verifyEmail,
  );
  router.post(
    '/password/forgot',
    limit('auth:forgot:ip', 5, 60 * MIN),
    limit('auth:forgot:email', 3, 60 * MIN, emailKey),
    validate({ body: forgotPasswordBody }),
    controller.forgotPassword,
  );
  router.post(
    '/password/reset',
    limit('auth:reset:ip', 10, 15 * MIN),
    validate({ body: resetPasswordBody }),
    controller.resetPassword,
  );
  // Per-phone and per-IP OTP limits live in the OTP service.
  router.post('/otp/request', validate({ body: otpRequestBody }), controller.requestOtp);
  router.post(
    '/otp/verify',
    limit('auth:otp-verify:ip', 20, 15 * MIN),
    validate({ body: otpVerifyBody }),
    controller.verifyOtp,
  );

  return router;
}

export function meRoutes(controller: ReturnType<typeof createAuthController>) {
  const router = Router();
  router.get('/session', requireAuth, controller.session);
  return router;
}

import express, { Router, type Request } from 'express';
import type { AppDeps } from '../app-deps.js';
import type { createAuthController } from '../controllers/auth.controller.js';
import type { OAuthController } from '../controllers/oauth.controller.js';
import type { createStaffController } from '../controllers/staff.controller.js';
import { PAIRING_RATE_LIMIT } from '../config/staff.js';
import { acceptInviteBody, pairDeviceBody } from '../validators/staff.validators.js';
import { requireAuth } from '../middlewares/authenticate.js';
import { sha256 } from '../utils/crypto.js';
import { rateLimit } from '../middlewares/rateLimit.js';
import { validate } from '../middlewares/validate.js';
import {
  changeEmailBody,
  confirmEmailBody,
  forgotPasswordBody,
  loginBody,
  otpRequestBody,
  otpVerifyBody,
  profileBody,
  registerBody,
  resendVerificationBody,
  resetPasswordBody,
  tokenBody,
  totpVerifyBody,
  verifyEmailCodeBody,
} from '../validators/auth.validators.js';

const MIN = 60;
const emailKey = (req: Request) =>
  String((req.body as { email?: unknown } | undefined)?.email ?? '')
    .trim()
    .toLowerCase() || 'none';

/** The signed part of the challenge token: its signature could be re-encoded to look different. */
const challengeKey = (req: Request) =>
  sha256(
    String((req.body as { challengeToken?: unknown } | undefined)?.challengeToken ?? '')
      .split('.')
      .slice(0, 2)
      .join('.'),
  );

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
    // Whatever the IP: a new challenge needs the password again, which is limited per email.
    limit('auth:totp:challenge', 5, 15 * MIN, challengeKey),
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
  // Same answer whatever the address; per-address limits keep someone's inbox from being flooded.
  router.post(
    '/verify-email/resend',
    limit('auth:verify-resend:ip', 10, 60 * MIN),
    limit('auth:verify-resend:email', 3, 15 * MIN, emailKey),
    limit('auth:verify-resend:email-day', 10, 24 * 60 * MIN, emailKey),
    validate({ body: resendVerificationBody }),
    controller.resendVerification,
  );
  // Five wrong tries end a code; these limits bound guessing across codes.
  router.post(
    '/verify-email/code',
    limit('auth:verify-code:ip', 20, 15 * MIN),
    limit('auth:verify-code:email', 10, 15 * MIN, emailKey),
    validate({ body: verifyEmailCodeBody }),
    controller.verifyEmailCode,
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

/**
 * Sign in with Google (F02 §13) and Apple (F36). Browser navigations: start sends the browser to
 * the provider, the callback signs in and redirects to the web app. Under /auth.
 */
export function oauthRoutes(deps: AppDeps, controller: OAuthController) {
  const router = Router();
  const limit = (keyPrefix: string) =>
    rateLimit(deps.redis, { keyPrefix, points: 30, durationSeconds: 15 * MIN, failOpen: false });
  router.get('/providers', controller.providers);
  router.get('/google/start', limit('auth:google-start:ip'), controller.google.start);
  router.get('/google/callback', limit('auth:google-callback:ip'), controller.google.callback);
  router.get('/apple/start', limit('auth:apple-start:ip'), controller.apple.start);
  router.get('/apple/callback', limit('auth:apple-callback:ip'), controller.apple.callback);
  router.post(
    '/apple/callback',
    limit('auth:apple-form:ip'),
    express.urlencoded({ extended: false, limit: '20kb' }),
    controller.apple.form,
  );
  return router;
}

/** Public staff endpoints (F15): accepting an invite, pairing a kitchen screen. Under /auth. */
export function staffAuthRoutes(
  deps: AppDeps,
  controller: ReturnType<typeof createStaffController>,
) {
  const router = Router();
  router.post(
    '/staff/accept-invite',
    rateLimit(deps.redis, {
      keyPrefix: 'auth:accept-invite:ip',
      points: 10,
      durationSeconds: 15 * MIN,
      failOpen: false,
    }),
    validate({ body: acceptInviteBody }),
    controller.acceptInvite,
  );
  router.post(
    '/device/pair',
    rateLimit(deps.redis, {
      keyPrefix: 'auth:device-pair:ip',
      ...PAIRING_RATE_LIMIT,
      failOpen: false,
    }),
    validate({ body: pairDeviceBody }),
    controller.pairDevice,
  );
  return router;
}

export function meRoutes(deps: AppDeps, controller: ReturnType<typeof createAuthController>) {
  const router = Router();
  const perUser = (keyPrefix: string, points: number, durationSeconds: number) =>
    rateLimit(deps.redis, {
      keyPrefix,
      points,
      durationSeconds,
      failOpen: false,
      key: (req) => req.auth?.userId ?? req.ip ?? 'unknown',
    });
  router.get('/session', requireAuth, controller.session);
  // F31: own name and email.
  router.patch('/profile', requireAuth, validate({ body: profileBody }), controller.updateProfile);
  router.post(
    '/email/change',
    requireAuth,
    perUser('me:email-change', 5, 60 * MIN),
    validate({ body: changeEmailBody }),
    controller.changeEmail,
  );
  router.post(
    '/email/confirm',
    requireAuth,
    perUser('me:email-confirm', 10, 15 * MIN),
    validate({ body: confirmEmailBody }),
    controller.confirmEmail,
  );
  router.delete('/email/change', requireAuth, controller.cancelEmailChange);
  return router;
}

import { ACCESS_TOKEN_TTL_SECONDS } from '../services/token.service.js';
import type { Redis } from 'ioredis';
import { createHash } from 'node:crypto';
import type { Request, RequestHandler, Response } from 'express';
import type { AuthConfig } from '../config/app-config.js';
import type { AccessService } from '../services/access.service.js';
import { actorRoleFromRequest } from '../services/audit.service.js';
import type { AuthService, RequestMeta, SessionResult } from '../services/auth.service.js';
import type { OtpService } from '../services/otp.service.js';
import type { TokenService } from '../services/token.service.js';
import { auditContextFromRequest } from '../services/audit.service.js';
import type { IdentityProvider } from '../models/auth.js';
import type { User } from '../models/users.js';
import type { ProfileService } from '../services/profile.service.js';
import type { OAuthController } from './oauth.controller.js';
import {
  COOKIES,
  clearSessionCookies,
  setGuestCookie,
  setSessionCookies,
} from '../utils/cookies.js';
import { AppError, Errors } from '../utils/errors.js';
import { normalizePhone } from '../utils/phone.js';
import type {
  AppleNativeBody,
  ChangeEmailBody,
  ConfirmEmailBody,
  ForgotPasswordBody,
  LoginBody,
  OtpRequestBody,
  OtpVerifyBody,
  ProfileBody,
  RegisterBody,
  ResendVerificationBody,
  ResetPasswordBody,
  TokenBody,
  TotpVerifyBody,
  VerifyEmailCodeBody,
} from '../validators/auth.validators.js';
import { membershipSummary } from '../views/merchant.view.js';
import { sessionView } from '../views/session.view.js';

interface Deps {
  config: AuthConfig;
  authService: AuthService;
  otpService: OtpService;
  tokens: TokenService;
  access: AccessService;
  profile: ProfileService;
}

const meta = (req: Request): RequestMeta => ({
  requestId: req.requestId,
  native: req.get('x-rdk-client') === 'native',
  ...(req.ip ? { ip: req.ip } : {}),
  ...(req.get('user-agent') ? { userAgent: req.get('user-agent') } : {}),
});

export function createAuthController({
  config,
  authService,
  otpService,
  tokens,
  access,
  profile,
}: Deps) {
  const memberships = async (userId: string) => membershipSummary(await access.get(userId));

  async function respondWithSession(res: Response, session: SessionResult) {
    const mobile = res.locals.mobile === true;
    if (!mobile) setSessionCookies(res, config, session);
    res.set('Cache-Control', 'no-store');
    const credentials = mobile
      ? {
          accessToken: session.accessToken,
          refreshToken: session.refreshToken,
          refreshExpiresAt: session.refreshExpiresAt,
          expiresIn: ACCESS_TOKEN_TTL_SECONDS,
        }
      : {};
    res.json({
      ...credentials,
      ...sessionView(session.user, {
        mfa: session.mfa,
        memberships: await memberships(session.user.id),
        ...(session.adminRole ? { adminRole: session.adminRole } : {}),
      }),
    });
  }

  const register: RequestHandler = async (req, res) => {
    await authService.register(req.valid.body as RegisterBody);
    // Same answer whether or not the email already has an account.
    res.status(202).json({ status: 'check_your_email' });
  };

  const login: RequestHandler = async (req, res) => {
    const result = await authService.login(req.valid.body as LoginBody, meta(req));
    if (result.kind === 'mfa_challenge') {
      res.json({ challenge: 'totp', challengeToken: result.challengeToken });
      return;
    }
    await respondWithSession(res, result);
  };

  const verifyTotp: RequestHandler = async (req, res) => {
    await respondWithSession(
      res,
      await authService.verifyAdminTotp(req.valid.body as TotpVerifyBody, meta(req)),
    );
  };

  const refresh: RequestHandler = async (req, res) => {
    const token = res.locals.mobile
      ? String(req.body?.refreshToken ?? '')
      : (req.cookies?.[COOKIES.refresh] as string | undefined);
    if (!token) throw new AppError('SESSION_INVALID', 401, 'Session expired, please log in');
    try {
      await respondWithSession(res, await authService.refresh(token, meta(req)));
    } catch (err) {
      if (!res.locals.mobile) clearSessionCookies(res, config);
      throw err;
    }
  };

  const logout: RequestHandler = async (req, res) => {
    await authService.logout(
      res.locals.mobile
        ? String(req.body?.refreshToken ?? '')
        : (req.cookies?.[COOKIES.refresh] as string | undefined),
    );
    if (!res.locals.mobile) clearSessionCookies(res, config);
    res.status(204).end();
  };

  const logoutAll: RequestHandler = async (req, res) => {
    await authService.logoutAll(req.auth!.userId, meta(req), actorRoleFromRequest(req));
    if (!res.locals.mobile) clearSessionCookies(res, config);
    res.status(204).end();
  };

  const verifyEmail: RequestHandler = async (req, res) => {
    await authService.verifyEmail((req.valid.body as TokenBody).token);
    res.status(204).end();
  };

  const verifyEmailCode: RequestHandler = async (req, res) => {
    await authService.verifyEmailCode(req.valid.body as VerifyEmailCodeBody);
    res.status(204).end();
  };

  const resendVerification: RequestHandler = async (req, res) => {
    await authService.resendVerification((req.valid.body as ResendVerificationBody).email);
    // Same answer whether or not the address has an unverified account.
    res.status(202).json({ status: 'check_your_email' });
  };

  const forgotPassword: RequestHandler = async (req, res) => {
    await authService.forgotPassword((req.valid.body as ForgotPasswordBody).email);
    res.status(202).json({ status: 'check_your_email' });
  };

  const resetPassword: RequestHandler = async (req, res) => {
    await authService.resetPassword(req.valid.body as ResetPasswordBody, meta(req));
    if (!res.locals.mobile) clearSessionCookies(res, config);
    res.status(204).end();
  };

  const requestOtp: RequestHandler = async (req, res) => {
    const body = req.valid.body as OtpRequestBody;
    if ((body.purpose === 'verify_phone' || body.purpose === 'reauth') && !req.auth) {
      throw Errors.unauthorized();
    }
    let locale = body.locale;
    if (body.purpose === 'reauth') {
      // F22: only to the account's own verified phone.
      const user = await authService.getUser(req.auth!.userId);
      if (
        !user.phoneVerifiedAt ||
        !user.phoneE164 ||
        normalizePhone(body.phone) !== user.phoneE164
      ) {
        throw new AppError('PHONE_NOT_VERIFIED', 400, "Use your account's verified phone number");
      }
      locale ??= user.locale;
    }
    if (!locale && req.auth) locale = (await authService.getUser(req.auth.userId)).locale;
    const result = await otpService.request({
      phone: body.phone,
      purpose: body.purpose,
      locale: locale ?? 'da',
      ...(req.auth ? { userId: req.auth.userId } : {}),
      ...(req.ip ? { ip: req.ip } : {}),
    });
    res.status(202).json(result);
  };

  const verifyOtp: RequestHandler = async (req, res) => {
    const body = req.valid.body as OtpVerifyBody;
    if (body.purpose === 'verify_phone') {
      if (!req.auth) throw Errors.unauthorized();
      const phone = await otpService.verify({ ...body, userId: req.auth.userId });
      const user = await authService.setVerifiedPhone(req.auth.userId, phone);
      res.json(
        sessionView(user, {
          mfa: req.auth.mfa,
          memberships: await memberships(user.id),
          ...(req.auth.adminRole ? { adminRole: req.auth.adminRole } : {}),
        }),
      );
      return;
    }

    if (body.purpose === 'reauth') {
      throw new AppError(
        'OTP_PURPOSE_NOT_ALLOWED',
        400,
        'Send this code with the export or deletion it confirms',
      );
    }
    const phone = await otpService.verify(body);
    const guestToken = await tokens.signGuest({ phone });
    if (res.locals.mobile) {
      res.json({ guest: { phone }, guestToken });
      return;
    }
    setGuestCookie(res, config, guestToken);
    res.json({ guest: { phone } });
  };

  /** The signed-in user as GET /me/session shows them. */
  const sendUser = async (req: Request, res: Response, user: User) => {
    res.set('Cache-Control', 'private, no-store');
    res.json(
      sessionView(user, {
        mfa: req.auth!.mfa,
        memberships: await memberships(user.id),
        ...(req.auth!.adminRole ? { adminRole: req.auth!.adminRole } : {}),
      }),
    );
  };

  const session: RequestHandler = async (req, res) =>
    sendUser(req, res, await authService.getUser(req.auth!.userId));

  // F31: own name and email.
  const updateProfile: RequestHandler = async (req, res) =>
    sendUser(req, res, await profile.updateName(req.auth!.userId, req.valid.body as ProfileBody));
  const changeEmail: RequestHandler = async (req, res) => {
    const result = await profile.requestEmailChange(
      req.auth!.userId,
      req.valid.body as ChangeEmailBody,
      auditContextFromRequest(req),
    );
    res.status(202).json(result);
  };
  const confirmEmail: RequestHandler = async (req, res) =>
    sendUser(
      req,
      res,
      await profile.confirmEmailChange(
        req.auth!.userId,
        req.auth!.sessionId,
        (req.valid.body as ConfirmEmailBody).code,
        auditContextFromRequest(req),
      ),
    );
  const cancelEmailChange: RequestHandler = async (req, res) => {
    await profile.cancelEmailChange(req.auth!.userId);
    res.status(204).end();
  };

  /** F36: Sign in with Apple on the iPhone (the token iOS gave the app). */
  const appleNative =
    (oauth: OAuthController): RequestHandler =>
    async (req, res) =>
      respondWithSession(res, await oauth.apple.native(req.valid.body as AppleNativeBody, req));

  /** The one-time code the web callback handed to the app (Google, or Apple on Android). */
  const exchangeGoogle =
    (redis: Redis): RequestHandler =>
    async (req, res) => {
      const { code, verifier } = req.valid.body as { code: string; verifier: string };
      const challenge = createHash('sha256').update(verifier).digest('base64url');
      const raw = await redis.getdel('oauth:mobile:' + challenge + ':' + code);
      if (!raw) throw Errors.unauthorized();
      const { provider, identity, locale } = JSON.parse(raw) as {
        provider?: IdentityProvider;
        identity: Parameters<AuthService['signInWithProvider']>[1];
        locale: 'da' | 'en';
      };
      await respondWithSession(
        res,
        await authService.signInWithProvider(provider ?? 'google', identity, { locale }, meta(req)),
      );
    };
  return {
    exchangeGoogle,
    appleNative,
    updateProfile,
    changeEmail,
    confirmEmail,
    cancelEmailChange,
    register,
    login,
    verifyTotp,
    refresh,
    logout,
    logoutAll,
    verifyEmail,
    verifyEmailCode,
    resendVerification,
    forgotPassword,
    resetPassword,
    requestOtp,
    verifyOtp,
    session,
  };
}

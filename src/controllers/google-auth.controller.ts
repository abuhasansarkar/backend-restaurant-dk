import type { Redis } from 'ioredis';
import { createHash } from 'node:crypto';
import type { Request, RequestHandler, Response } from 'express';
import type { AuthConfig } from '../config/app-config.js';
import { logger } from '../config/logger.js';
import { GoogleAuthError, type GoogleProvider } from '../integrations/oauth/google-provider.js';
import type { Locale } from '../models/users.js';
import type { AuthService, RequestMeta } from '../services/auth.service.js';
import { OAUTH_STATE_TTL_SECONDS, type TokenService } from '../services/token.service.js';
import { setSessionCookies } from '../utils/cookies.js';
import { randomToken, safeEqual } from '../utils/crypto.js';
import { AppError } from '../utils/errors.js';
import { googleCallbackQuery, googleStartQuery } from '../validators/auth.validators.js';

/** Holds the signed state between start and callback; only ever sent to these two endpoints. */
export const OAUTH_COOKIE = 'rdk_oauth';
export const OAUTH_COOKIE_PATH = '/api/v1/auth/google';

/** `?error=` values the sign-in page shows a message for. */
export type GoogleSignInError =
  | 'google_unavailable'
  | 'google_cancelled'
  | 'google_failed'
  | 'google_unverified'
  | 'google_business'
  | 'google_mismatch'
  | 'blocked';

const SERVICE_ERRORS: Record<string, GoogleSignInError> = {
  GOOGLE_EMAIL_UNVERIFIED: 'google_unverified',
  GOOGLE_BUSINESS_ACCOUNT: 'google_business',
  GOOGLE_ACCOUNT_MISMATCH: 'google_mismatch',
  ACCOUNT_BLOCKED: 'blocked',
  ACCOUNT_CLOSED: 'google_failed',
};

interface Deps {
  config: AuthConfig;
  authService: AuthService;
  tokens: TokenService;
  google?: GoogleProvider;
  redis?: Redis;
}

const meta = (req: Request): RequestMeta => ({
  requestId: req.requestId,
  ...(req.ip ? { ip: req.ip } : {}),
  ...(req.get('user-agent') ? { userAgent: req.get('user-agent') } : {}),
});

/**
 * Sign in with Google (F02 §13). Both endpoints are browser navigations, so every outcome is a
 * redirect to the web app: `/login/google` on success (it loads the session and merges a guest
 * cart), `/login?error=…` otherwise.
 */
export function createGoogleAuthController({ config, authService, tokens, google, redis }: Deps) {
  const cookieOptions = {
    httpOnly: true,
    secure: config.cookieSecure,
    // Lax: sent on the top-level redirect back from Google.
    sameSite: 'lax' as const,
    path: OAUTH_COOKIE_PATH,
    ...(config.cookieDomain ? { domain: config.cookieDomain } : {}),
  };

  /** Danish is the default locale without a prefix, English uses /en (as in emails). */
  const appUrl = (locale: Locale, path: string, params: Record<string, string | undefined>) => {
    const query = new URLSearchParams(
      Object.entries(params).filter((e): e is [string, string] => !!e[1]),
    ).toString();
    return `${config.appPublicUrl}${locale === 'da' ? '' : `/${locale}`}${path}${query ? `?${query}` : ''}`;
  };

  const fail = (res: Response, locale: Locale, error: GoogleSignInError, next?: string) => {
    res.set('Cache-Control', 'no-store');
    res.redirect(302, appUrl(locale, '/login', { error, next }));
  };

  /** GET /auth/providers: which sign-in buttons to show. */
  const providers: RequestHandler = (_req, res) => {
    res.set('Cache-Control', 'public, max-age=300');
    res.json({ google: !!google });
  };

  /** GET /auth/google/start?locale=&next=: off to Google's account chooser. */
  const start: RequestHandler = async (req, res) => {
    const query = googleStartQuery.parse(req.query);
    if (!google) return fail(res, query.locale, 'google_unavailable', query.next);

    const state = randomToken(16);
    const nonce = randomToken(16);
    const verifier = randomToken(32);
    const signed = await tokens.signOAuthState({
      state,
      nonce,
      verifier,
      locale: query.locale,
      ...(query.mobileChallenge ? { mobileChallenge: query.mobileChallenge } : {}),
      ...(query.next ? { next: query.next } : {}),
    });
    res.cookie(OAUTH_COOKIE, signed, { ...cookieOptions, maxAge: OAUTH_STATE_TTL_SECONDS * 1000 });
    res.set('Cache-Control', 'no-store');
    res.redirect(
      302,
      google.authorizationUrl({
        state,
        nonce,
        codeChallenge: createHash('sha256').update(verifier).digest('base64url'),
        ...(query.login_hint ? { loginHint: query.login_hint } : {}),
      }),
    );
  };

  /** GET /auth/google/callback?code=&state=: verify, sign in, back to the app. */
  const callback: RequestHandler = async (req, res) => {
    const raw = req.cookies?.[OAUTH_COOKIE] as string | undefined;
    // Single use: whatever happens next, the state is gone.
    res.clearCookie(OAUTH_COOKIE, cookieOptions);
    const saved = raw ? await tokens.verifyOAuthState(raw) : null;
    const parsed = googleCallbackQuery.safeParse(req.query);
    const query = parsed.success ? parsed.data : {};
    const locale = saved?.locale ?? 'da';
    const next = saved?.next;

    if (!google) return fail(res, locale, 'google_unavailable', next);
    if (query.error === 'access_denied') return fail(res, locale, 'google_cancelled', next);
    // No cookie (expired, other browser) or a state that is not ours: refuse (login CSRF).
    if (!saved || !query.state || !query.code || !safeEqual(query.state, saved.state)) {
      logger.warn({ requestId: req.requestId, hasState: !!saved }, 'Google callback refused');
      return fail(res, locale, 'google_failed', next);
    }

    try {
      const identity = await google.exchange({
        code: query.code,
        codeVerifier: saved.verifier,
        nonce: saved.nonce,
      });
      if (saved.mobileChallenge && redis) {
        const code = randomToken(32);
        await redis.set(
          'oauth:mobile:' + saved.mobileChallenge + ':' + code,
          JSON.stringify({ identity, locale }),
          'EX',
          60,
        );
        res
          .set('Cache-Control', 'no-store')
          .redirect(302, appUrl(locale, '/login/google', {}) + '#code=' + code);
        return;
      }
      const session = await authService.signInWithGoogle(identity, { locale }, meta(req));
      setSessionCookies(res, config, session);
      res.set('Cache-Control', 'no-store');
      res.redirect(302, appUrl(locale, '/login/google', { next }));
    } catch (err) {
      if (err instanceof AppError && SERVICE_ERRORS[err.code]) {
        return fail(res, locale, SERVICE_ERRORS[err.code]!, next);
      }
      logger[err instanceof GoogleAuthError ? 'warn' : 'error'](
        { err, requestId: req.requestId },
        'Google sign-in failed',
      );
      fail(res, locale, 'google_failed', next);
    }
  };

  return { providers, start, callback };
}

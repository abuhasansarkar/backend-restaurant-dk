import type { Redis } from 'ioredis';
import { createHash } from 'node:crypto';
import type { CookieOptions, Request, RequestHandler, Response } from 'express';
import type { AuthConfig } from '../config/app-config.js';
import { logger } from '../config/logger.js';
import {
  AppleAuthError,
  type AppleIdentity,
  type AppleName,
  type AppleProvider,
} from '../integrations/oauth/apple-provider.js';
import { GoogleAuthError, type GoogleProvider } from '../integrations/oauth/google-provider.js';
import type { IdentityProvider } from '../models/auth.js';
import type { Locale } from '../models/users.js';
import type { AuthService, ProviderIdentity, RequestMeta } from '../services/auth.service.js';
import { OAUTH_STATE_TTL_SECONDS, type TokenService } from '../services/token.service.js';
import { setSessionCookies } from '../utils/cookies.js';
import { encrypt, randomToken, safeEqual, sha256 } from '../utils/crypto.js';
import { AppError, Errors } from '../utils/errors.js';
import {
  appleFormBody,
  googleCallbackQuery,
  googleStartQuery,
  type AppleNativeBody,
} from '../validators/auth.validators.js';

/** Holds the signed state between start and callback; only ever sent to these two endpoints. */
export const OAUTH_COOKIE = 'rdk_oauth';
export const oauthCookiePath = (provider: IdentityProvider) => `/api/v1/auth/${provider}`;

/** `?error=` values the sign-in page shows a message for. */
type SignInError =
  | `${IdentityProvider}_${'unavailable' | 'cancelled' | 'failed' | 'unverified' | 'business' | 'mismatch'}`
  | 'blocked';

const serviceError = (provider: IdentityProvider, code: string): SignInError | undefined => {
  const p = provider.toUpperCase();
  const errors: Record<string, SignInError> = {
    [`${p}_EMAIL_UNVERIFIED`]: `${provider}_unverified`,
    [`${p}_BUSINESS_ACCOUNT`]: `${provider}_business`,
    [`${p}_ACCOUNT_MISMATCH`]: `${provider}_mismatch`,
    ACCOUNT_BLOCKED: 'blocked',
    ACCOUNT_CLOSED: `${provider}_failed`,
  };
  return errors[code];
};

interface Deps {
  config: AuthConfig;
  authService: AuthService;
  tokens: TokenService;
  google?: GoogleProvider;
  apple?: AppleProvider;
  redis: Redis;
}

const meta = (req: Request): RequestMeta => ({
  requestId: req.requestId,
  ...(req.get('x-rdk-client') === 'native' ? { native: true } : {}),
  ...(req.ip ? { ip: req.ip } : {}),
  ...(req.get('user-agent') ? { userAgent: req.get('user-agent') } : {}),
});

/** Apple's token for a later revocation is stored encrypted, never in readable form. */
export function appleToIdentity(identity: AppleIdentity, encryptionKey: Buffer): ProviderIdentity {
  const { refresh, ...rest } = identity;
  return {
    ...rest,
    ...(refresh ? { refreshTokenEnc: encrypt(encryptionKey, JSON.stringify(refresh)) } : {}),
  };
}

/** Apple's first POST carries the name; it waits here (Redis) for the callback of the same state. */
const appleNameKey = (state: string) => `oauth:apple:name:${sha256(state)}`;

/**
 * Sign in with Google (F02 §13) and Apple (F36). Start and callback are browser navigations, so
 * every outcome is a redirect to the web app: `/login/google` on success (it loads the session and
 * merges a guest cart), `/login?error=…` otherwise.
 */
export function createOAuthController(deps: Deps) {
  const { config, authService, tokens, google, apple, redis } = deps;
  const webApple = apple?.web ? apple : undefined;

  /** Danish is the default locale without a prefix, English uses /en (as in emails). */
  const appUrl = (locale: Locale, path: string, params: Record<string, string | undefined>) => {
    const query = new URLSearchParams(
      Object.entries(params).filter((e): e is [string, string] => !!e[1]),
    ).toString();
    return `${config.appPublicUrl}${locale === 'da' ? '' : `/${locale}`}${path}${query ? `?${query}` : ''}`;
  };

  const fail = (res: Response, locale: Locale, error: SignInError, next?: string) => {
    res.set('Cache-Control', 'no-store');
    res.redirect(302, appUrl(locale, '/login', { error, next }));
  };

  /** GET /auth/providers: which sign-in buttons to show. */
  const providers: RequestHandler = (_req, res) => {
    res.set('Cache-Control', 'public, max-age=300');
    res.json({ google: !!google, apple: !!webApple, appleNative: !!apple?.native });
  };

  function flow(
    provider: IdentityProvider,
    enabled: boolean,
    authorizationUrl: (r: {
      state: string;
      nonce: string;
      codeChallenge: string;
      loginHint?: string;
    }) => string,
    exchange: (r: {
      code: string;
      verifier: string;
      nonce: string;
      state: string;
    }) => Promise<ProviderIdentity>,
  ) {
    const cookieOptions: CookieOptions = {
      httpOnly: true,
      secure: config.cookieSecure,
      // Lax: sent on the top-level redirect back from the provider.
      sameSite: 'lax',
      path: oauthCookiePath(provider),
      ...(config.cookieDomain ? { domain: config.cookieDomain } : {}),
    };

    /** GET /auth/:provider/start?locale=&next=: off to the provider's own sign-in page. */
    const start: RequestHandler = async (req, res) => {
      const query = googleStartQuery.parse(req.query);
      if (!enabled) return fail(res, query.locale, `${provider}_unavailable`, query.next);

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
      res.cookie(OAUTH_COOKIE, signed, {
        ...cookieOptions,
        maxAge: OAUTH_STATE_TTL_SECONDS * 1000,
      });
      res.set('Cache-Control', 'no-store');
      res.redirect(
        302,
        authorizationUrl({
          state,
          nonce,
          codeChallenge: createHash('sha256').update(verifier).digest('base64url'),
          ...(query.login_hint ? { loginHint: query.login_hint } : {}),
        }),
      );
    };

    /** GET /auth/:provider/callback?code=&state=: verify, sign in, back to the app. */
    const callback: RequestHandler = async (req, res) => {
      const raw = req.cookies?.[OAUTH_COOKIE] as string | undefined;
      // Single use: whatever happens next, the state is gone.
      res.clearCookie(OAUTH_COOKIE, cookieOptions);
      const saved = raw ? await tokens.verifyOAuthState(raw) : null;
      const parsed = googleCallbackQuery.safeParse(req.query);
      const query = parsed.success ? parsed.data : {};
      const locale = saved?.locale ?? 'da';
      const next = saved?.next;

      if (!enabled) return fail(res, locale, `${provider}_unavailable`, next);
      if (query.error === 'access_denied' || query.error === 'user_cancelled_authorize') {
        return fail(res, locale, `${provider}_cancelled`, next);
      }
      // No cookie (expired, other browser) or a state that is not ours: refuse (login CSRF).
      if (!saved || !query.state || !query.code || !safeEqual(query.state, saved.state)) {
        logger.warn({ requestId: req.requestId, provider, hasState: !!saved }, 'OAuth refused');
        return fail(res, locale, `${provider}_failed`, next);
      }

      try {
        const identity = await exchange({
          code: query.code,
          verifier: saved.verifier,
          nonce: saved.nonce,
          state: saved.state,
        });
        if (saved.mobileChallenge) {
          const code = randomToken(32);
          await redis.set(
            'oauth:mobile:' + saved.mobileChallenge + ':' + code,
            JSON.stringify({ provider, identity, locale }),
            'EX',
            60,
          );
          res
            .set('Cache-Control', 'no-store')
            .redirect(302, appUrl(locale, '/login/google', {}) + '#code=' + code);
          return;
        }
        const session = await authService.signInWithProvider(
          provider,
          identity,
          { locale },
          meta(req),
        );
        setSessionCookies(res, config, session);
        res.set('Cache-Control', 'no-store');
        res.redirect(302, appUrl(locale, '/login/google', { next }));
      } catch (err) {
        const known = err instanceof AppError ? serviceError(provider, err.code) : undefined;
        if (known) return fail(res, locale, known, next);
        const refused = err instanceof GoogleAuthError || err instanceof AppleAuthError;
        logger[refused ? 'warn' : 'error'](
          { err, requestId: req.requestId, provider },
          'Provider sign-in failed',
        );
        fail(res, locale, `${provider}_failed`, next);
      }
    };

    return { start, callback };
  }

  /**
   * POST /auth/apple/callback: Apple posts the result across sites, so the browser leaves our Lax
   * state cookie out. We only pass it on to the GET callback, where the cookie is there again and
   * everything is checked. The name (sent once, ever) waits in Redis, not in a URL.
   */
  const appleForm: RequestHandler = async (req, res) => {
    const parsed = appleFormBody.safeParse(req.body);
    const body = parsed.success ? parsed.data : {};
    if (body.state && body.user) {
      let name: AppleName | undefined;
      try {
        const user = JSON.parse(body.user) as { name?: Record<string, unknown> };
        const part = (v: unknown) => (typeof v === 'string' ? v.slice(0, 80) : null);
        name = { firstName: part(user.name?.firstName), lastName: part(user.name?.lastName) };
      } catch {
        // Not JSON: sign in without a name.
      }
      if (name) await redis.set(appleNameKey(body.state), JSON.stringify(name), 'EX', 300);
    }
    const query = new URLSearchParams(
      (['state', 'code', 'error'] as const).flatMap((k) => (body[k] ? [[k, body[k]!]] : [])),
    );
    res.set('Cache-Control', 'no-store');
    res.redirect(303, `${oauthCookiePath('apple')}/callback?${query}`);
  };

  /** POST /mobile/auth/apple: the identity token iOS gave the app. */
  const appleNative = async (
    body: AppleNativeBody,
    req: Request,
  ): ReturnType<AuthService['signInWithProvider']> => {
    if (!apple?.native) throw Errors.notFound('Sign in with Apple');
    let identity: AppleIdentity;
    try {
      identity = await apple.verifyNative({
        identityToken: body.identityToken,
        nonce: body.nonce,
        ...(body.authorizationCode ? { authorizationCode: body.authorizationCode } : {}),
        name: { firstName: body.firstName ?? null, lastName: body.lastName ?? null },
      });
    } catch (err) {
      logger.warn({ err, requestId: req.requestId }, 'Apple sign-in refused');
      throw new AppError('APPLE_SIGNIN_FAILED', 401, 'Apple sign-in could not be verified');
    }
    // A token signs in once: a copied one is useless.
    const fresh = await redis.set(
      `oauth:apple:nonce:${sha256(body.nonce)}`,
      '1',
      'EX',
      86_400,
      'NX',
    );
    if (!fresh) {
      throw new AppError('APPLE_SIGNIN_FAILED', 401, 'Apple sign-in could not be verified');
    }
    return authService.signInWithProvider(
      'apple',
      appleToIdentity(identity, config.encryptionKey),
      { locale: body.locale },
      meta(req),
    );
  };

  return {
    providers,
    google: flow(
      'google',
      !!google,
      (r) => google!.authorizationUrl(r),
      ({ code, verifier, nonce }) => google!.exchange({ code, codeVerifier: verifier, nonce }),
    ),
    apple: {
      ...flow(
        'apple',
        !!webApple,
        (r) => webApple!.authorizationUrl(r),
        async ({ code, nonce, state }) => {
          const saved = await redis.getdel(appleNameKey(state));
          const identity = await webApple!.exchange({
            code,
            nonce,
            ...(saved ? { name: JSON.parse(saved) as AppleName } : {}),
          });
          return appleToIdentity(identity, config.encryptionKey);
        },
      ),
      form: appleForm,
      native: appleNative,
    },
  };
}

export type OAuthController = ReturnType<typeof createOAuthController>;

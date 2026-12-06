import type { CookieOptions, Response } from 'express';
import type { AuthConfig } from '../config/app-config.js';
import { CART_TTL_DAYS } from '../config/cart.js';
import { ACCESS_TOKEN_TTL_SECONDS, GUEST_TOKEN_TTL_SECONDS } from '../services/token.service.js';

export const COOKIES = {
  access: 'rdk_access',
  refresh: 'rdk_refresh',
  guest: 'rdk_guest',
  csrf: 'rdk_csrf',
  /** Opaque guest cart token (F12); the database stores only its hash. */
  cart: 'rdk_cart',
} as const;

/** The refresh cookie is only ever sent to the auth endpoints. */
export const REFRESH_COOKIE_PATH = '/api/v1/auth';

function base(config: AuthConfig): CookieOptions {
  return {
    httpOnly: true,
    secure: config.cookieSecure,
    sameSite: 'lax',
    ...(config.cookieDomain ? { domain: config.cookieDomain } : {}),
  };
}

export interface IssuedSession {
  accessToken: string;
  refreshToken: string;
  refreshExpiresAt: Date;
}

export function setSessionCookies(res: Response, config: AuthConfig, session: IssuedSession) {
  res.cookie(COOKIES.access, session.accessToken, {
    ...base(config),
    path: '/',
    maxAge: ACCESS_TOKEN_TTL_SECONDS * 1000,
  });
  res.cookie(COOKIES.refresh, session.refreshToken, {
    ...base(config),
    path: REFRESH_COOKIE_PATH,
    expires: session.refreshExpiresAt,
  });
}

export function clearSessionCookies(res: Response, config: AuthConfig) {
  res.clearCookie(COOKIES.access, { ...base(config), path: '/' });
  res.clearCookie(COOKIES.refresh, { ...base(config), path: REFRESH_COOKIE_PATH });
}

export function setGuestCookie(res: Response, config: AuthConfig, token: string) {
  res.cookie(COOKIES.guest, token, {
    ...base(config),
    path: '/',
    maxAge: GUEST_TOKEN_TTL_SECONDS * 1000,
  });
}

export function setCartCookie(res: Response, config: AuthConfig, token: string) {
  res.cookie(COOKIES.cart, token, {
    ...base(config),
    path: '/',
    maxAge: CART_TTL_DAYS * 24 * 3600 * 1000,
  });
}

export function clearCartCookie(res: Response, config: AuthConfig) {
  res.clearCookie(COOKIES.cart, { ...base(config), path: '/' });
}

/** Readable by the frontend JavaScript (double-submit CSRF pattern). */
export function setCsrfCookie(res: Response, config: AuthConfig, token: string) {
  res.cookie(COOKIES.csrf, token, { ...base(config), httpOnly: false, path: '/' });
}

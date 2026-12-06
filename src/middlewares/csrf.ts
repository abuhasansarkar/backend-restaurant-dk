import type { RequestHandler } from 'express';
import type { AuthConfig } from '../config/app-config.js';
import { COOKIES, setCsrfCookie } from '../utils/cookies.js';
import { randomToken, safeEqual } from '../utils/crypto.js';
import { AppError } from '../utils/errors.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const SESSION_COOKIES = [COOKIES.access, COOKIES.refresh, COOKIES.guest, COOKIES.cart];

/**
 * Double-submit CSRF protection (F02 §8), on top of SameSite=Lax cookies.
 * - Every response makes sure a readable `rdk_csrf` cookie exists.
 * - Unsafe requests that carry a session cookie must echo it in the `x-csrf-token` header.
 * Requests without session cookies (first login, Bearer-token clients) cannot be forged into
 * acting as a user, so they pass.
 */
export function csrfProtection(config: AuthConfig): RequestHandler {
  return (req, res, next) => {
    const cookies = (req.cookies ?? {}) as Record<string, string | undefined>;
    let token = cookies[COOKIES.csrf];
    if (!token) {
      token = randomToken(24);
      setCsrfCookie(res, config, token);
    }

    if (SAFE_METHODS.has(req.method)) return next();
    if (!SESSION_COOKIES.some((name) => cookies[name])) return next();

    const header = req.get('x-csrf-token');
    const cookieToken = cookies[COOKIES.csrf];
    if (!header || !cookieToken || !safeEqual(header, cookieToken)) {
      return next(new AppError('CSRF_INVALID', 403, 'Missing or invalid CSRF token'));
    }
    next();
  };
}

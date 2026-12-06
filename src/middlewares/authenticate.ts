import type { RequestHandler } from 'express';
import type { TokenService } from '../services/token.service.js';
import { COOKIES } from '../utils/cookies.js';
import { Errors } from '../utils/errors.js';

/**
 * Reads the access token (httpOnly cookie, or `Authorization: Bearer` for non-browser clients) and
 * the guest token. Never rejects by itself: use `requireAuth` on protected routes.
 */
export function authenticate(tokens: TokenService): RequestHandler {
  return async (req, _res, next) => {
    const header = req.get('authorization');
    const bearer = header?.startsWith('Bearer ') ? header.slice(7) : undefined;
    const accessToken = bearer ?? (req.cookies?.[COOKIES.access] as string | undefined);
    if (accessToken) {
      const claims = await tokens.verifyAccess(accessToken);
      if (claims) req.auth = claims;
    }

    const guestToken = req.cookies?.[COOKIES.guest] as string | undefined;
    if (guestToken) {
      const guest = await tokens.verifyGuest(guestToken);
      if (guest) req.guest = guest;
    }
    next();
  };
}

export const requireAuth: RequestHandler = (req, _res, next) => {
  next(req.auth ? undefined : Errors.unauthorized());
};

// Admin routes use authorizeAdmin(permission) from ./tenant.ts (F03).

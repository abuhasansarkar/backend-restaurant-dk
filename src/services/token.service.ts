import { SignJWT, jwtVerify } from 'jose';
import type { AdminRole } from '../models/users.js';

const ISSUER = 'restaurant-dk';
const AUDIENCE = 'restaurant-dk-api';

export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;
export const MFA_CHALLENGE_TTL_SECONDS = 5 * 60;
export const GUEST_TOKEN_TTL_SECONDS = 7 * 24 * 3600;
/** Time to pick a Google account and come back. */
export const OAUTH_STATE_TTL_SECONDS = 10 * 60;

type TokenKind = 'access' | 'mfa_challenge' | 'guest' | 'oauth';

export interface AccessClaims {
  userId: string;
  /** Refresh-token family = one login session. */
  sessionId: string;
  managed?: boolean;
  native?: boolean;
  adminRole?: AdminRole;
  mfa: boolean;
}

export interface GuestClaims {
  phone: string;
}

/**
 * The browser's half of a Google sign-in (F02 §13), in an httpOnly cookie until the callback:
 * `state` must come back from Google unchanged, the ID token must carry `nonce`, and `verifier`
 * is the PKCE secret. Signed, so it cannot be forged or altered.
 */
export interface OAuthStateClaims {
  state: string;
  nonce: string;
  verifier: string;
  locale: 'da' | 'en';
  /** Safe relative path to return to. */
  next?: string;
  mobileChallenge?: string;
}

/** Signs and verifies our short-lived JWTs (HS256). Each token kind has its own `t` claim. */
export function createTokenService(secret: string) {
  const key = new TextEncoder().encode(secret);

  async function sign(
    kind: TokenKind,
    subject: string,
    claims: Record<string, unknown>,
    ttlSeconds: number,
  ) {
    return new SignJWT({ t: kind, ...claims })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(subject)
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setIssuedAt()
      .setExpirationTime(Math.floor(Date.now() / 1000) + ttlSeconds)
      .sign(key);
  }

  async function verify(kind: TokenKind, token: string) {
    try {
      const { payload } = await jwtVerify(token, key, {
        issuer: ISSUER,
        audience: AUDIENCE,
        algorithms: ['HS256'],
      });
      if (payload.t !== kind || typeof payload.sub !== 'string') return null;
      return payload;
    } catch {
      return null;
    }
  }

  return {
    signAccess(claims: AccessClaims): Promise<string> {
      return sign(
        'access',
        claims.userId,
        {
          sid: claims.sessionId,
          ...(claims.managed ? { managed: true } : {}),
          ...(claims.native ? { native: true } : {}),
          mfa: claims.mfa,
          ...(claims.adminRole ? { adm: claims.adminRole } : {}),
        },
        ACCESS_TOKEN_TTL_SECONDS,
      );
    },

    async verifyAccess(token: string): Promise<AccessClaims | null> {
      const payload = await verify('access', token);
      if (!payload || typeof payload.sid !== 'string') return null;
      return {
        userId: payload.sub!,
        sessionId: payload.sid,
        ...(payload.managed === true ? { managed: true } : {}),
        ...(payload.native === true ? { native: true } : {}),
        mfa: payload.mfa === true,
        ...(typeof payload.adm === 'string' ? { adminRole: payload.adm as AdminRole } : {}),
      };
    },

    signMfaChallenge(userId: string): Promise<string> {
      return sign('mfa_challenge', userId, {}, MFA_CHALLENGE_TTL_SECONDS);
    },

    async verifyMfaChallenge(token: string): Promise<string | null> {
      const payload = await verify('mfa_challenge', token);
      return payload?.sub ?? null;
    },

    signGuest(claims: GuestClaims): Promise<string> {
      return sign('guest', claims.phone, {}, GUEST_TOKEN_TTL_SECONDS);
    },

    signOAuthState(claims: OAuthStateClaims): Promise<string> {
      return sign(
        'oauth',
        claims.state,
        {
          nonce: claims.nonce,
          ...(claims.mobileChallenge ? { mc: claims.mobileChallenge } : {}),
          pkce: claims.verifier,
          loc: claims.locale,
          ...(claims.next ? { next: claims.next } : {}),
        },
        OAUTH_STATE_TTL_SECONDS,
      );
    },

    async verifyOAuthState(token: string): Promise<OAuthStateClaims | null> {
      const p = await verify('oauth', token);
      if (!p || typeof p.nonce !== 'string' || typeof p.pkce !== 'string') return null;
      return {
        state: p.sub!,
        nonce: p.nonce,
        ...(typeof p.mc === 'string' ? { mobileChallenge: p.mc } : {}),
        verifier: p.pkce,
        locale: p.loc === 'en' ? 'en' : 'da',
        ...(typeof p.next === 'string' ? { next: p.next } : {}),
      };
    },

    async verifyGuest(token: string): Promise<GuestClaims | null> {
      const payload = await verify('guest', token);
      return payload?.sub ? { phone: payload.sub } : null;
    },
  };
}

export type TokenService = ReturnType<typeof createTokenService>;

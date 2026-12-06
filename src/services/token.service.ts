import { SignJWT, jwtVerify } from 'jose';
import type { AdminRole } from '../models/users.js';

const ISSUER = 'restaurant-dk';
const AUDIENCE = 'restaurant-dk-api';

export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;
export const MFA_CHALLENGE_TTL_SECONDS = 5 * 60;
export const GUEST_TOKEN_TTL_SECONDS = 7 * 24 * 3600;

type TokenKind = 'access' | 'mfa_challenge' | 'guest';

export interface AccessClaims {
  userId: string;
  /** Refresh-token family = one login session. */
  sessionId: string;
  adminRole?: AdminRole;
  mfa: boolean;
}

export interface GuestClaims {
  phone: string;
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

    async verifyGuest(token: string): Promise<GuestClaims | null> {
      const payload = await verify('guest', token);
      return payload?.sub ? { phone: payload.sub } : null;
    },
  };
}

export type TokenService = ReturnType<typeof createTokenService>;

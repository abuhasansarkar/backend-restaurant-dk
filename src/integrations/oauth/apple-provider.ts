import { createRemoteJWKSet, importPKCS8, jwtVerify, SignJWT, type JWTVerifyGetKey } from 'jose';
import { logger } from '../../config/logger.js';
import { sha256 } from '../../utils/crypto.js';

/**
 * "Sign in with Apple" (F36). Web and Android use the authorization code flow (Apple posts the
 * code back to our callback); the iPhone app sends the identity token it got from iOS. Either way
 * the token is verified here (signature, issuer, audience, expiry, nonce) before any claim counts.
 *
 * Apple requires apps to revoke the user's tokens when the account is deleted, so the refresh
 * token is kept (encrypted) together with the client id it was issued to.
 */

export interface AppleRefreshToken {
  clientId: string;
  token: string;
}

/** Who Apple says signed in. The email can be a private relay address, or missing. */
export interface AppleIdentity {
  subject: string;
  email?: string;
  emailVerified: boolean;
  givenName?: string;
  familyName?: string;
  refresh?: AppleRefreshToken;
}

export interface AppleName {
  firstName?: string | null;
  lastName?: string | null;
}

export interface AppleProvider {
  /** The website flow (needs a Services ID). */
  readonly web: boolean;
  /** The iPhone app flow (needs the app's bundle ID). */
  readonly native: boolean;
  authorizationUrl(request: { state: string; nonce: string; loginHint?: string }): string;
  /** Web: swaps the callback's code for the verified identity. `name` is only sent the first time. */
  exchange(input: { code: string; nonce: string; name?: AppleName }): Promise<AppleIdentity>;
  /** iOS: verifies the identity token; `nonce` is the raw value whose SHA-256 the app gave iOS. */
  verifyNative(input: {
    identityToken: string;
    nonce: string;
    authorizationCode?: string;
    name?: AppleName;
  }): Promise<AppleIdentity>;
  /** Ends our access to the Apple account (account deletion). */
  revoke(refresh: AppleRefreshToken): Promise<void>;
}

/** Apple refused the code or sent a token that does not verify. */
export class AppleAuthError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'AppleAuthError';
  }
}

export const APPLE_ISSUER = 'https://appleid.apple.com';
export const APPLE_AUTH_URL = `${APPLE_ISSUER}/auth/authorize`;
export const APPLE_TOKEN_URL = `${APPLE_ISSUER}/auth/token`;
export const APPLE_REVOKE_URL = `${APPLE_ISSUER}/auth/revoke`;
export const APPLE_JWKS_URL = `${APPLE_ISSUER}/auth/keys`;

export interface AppleOidcOptions {
  teamId: string;
  keyId: string;
  /** The .p8 key's text (PKCS#8 PEM). */
  privateKey: string;
  /** Services ID (website). */
  serviceId?: string;
  /** Bundle ID of the iPhone app. */
  bundleId?: string;
  /** Our callback, exactly as registered on the Services ID. */
  redirectUri: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
  /** Tests pass local keys; production fetches (and caches) Apple's published keys. */
  jwks?: JWTVerifyGetKey;
}

const names = (name: AppleName | undefined) => ({
  ...(name?.firstName?.trim() ? { givenName: name.firstName.trim() } : {}),
  ...(name?.lastName?.trim() ? { familyName: name.lastName.trim() } : {}),
});

export class AppleOidcProvider implements AppleProvider {
  readonly web: boolean;
  readonly native: boolean;
  private readonly fetchImpl: typeof fetch;
  private readonly jwks: JWTVerifyGetKey;

  constructor(private readonly options: AppleOidcOptions) {
    this.web = !!options.serviceId;
    this.native = !!options.bundleId;
    this.fetchImpl = options.fetch ?? fetch;
    this.jwks = options.jwks ?? createRemoteJWKSet(new URL(APPLE_JWKS_URL));
  }

  authorizationUrl({ state, nonce }: { state: string; nonce: string }): string {
    if (!this.options.serviceId) throw new AppleAuthError('No Services ID configured');
    const url = new URL(APPLE_AUTH_URL);
    url.search = new URLSearchParams({
      client_id: this.options.serviceId,
      redirect_uri: this.options.redirectUri,
      response_type: 'code',
      scope: 'name email',
      // Apple requires form_post when the name or email is asked for.
      response_mode: 'form_post',
      state,
      nonce,
    }).toString();
    return url.toString();
  }

  /** Apple's client secret: a short-lived ES256 token signed with the .p8 key. */
  private async clientSecret(clientId: string): Promise<string> {
    const key = await importPKCS8(this.options.privateKey, 'ES256');
    return new SignJWT({})
      .setProtectedHeader({ alg: 'ES256', kid: this.options.keyId })
      .setIssuer(this.options.teamId)
      .setSubject(clientId)
      .setAudience(APPLE_ISSUER)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(key);
  }

  private async post(url: string, clientId: string, params: Record<string, string>) {
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: new URLSearchParams({
          client_id: clientId,
          client_secret: await this.clientSecret(clientId),
          ...params,
        }),
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 10_000),
      });
    } catch (err) {
      throw new AppleAuthError('Apple is unreachable', { cause: err });
    }
    const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok) {
      const reason = typeof body.error === 'string' ? body.error : `HTTP ${response.status}`;
      throw new AppleAuthError(`Apple refused the request: ${reason}`);
    }
    return body;
  }

  private async redeem(code: string, clientId: string, redirectUri?: string) {
    return this.post(APPLE_TOKEN_URL, clientId, {
      code,
      grant_type: 'authorization_code',
      ...(redirectUri ? { redirect_uri: redirectUri } : {}),
    });
  }

  private async identity(token: string, audience: string, nonce: string): Promise<AppleIdentity> {
    let claims: Record<string, unknown>;
    try {
      ({ payload: claims } = await jwtVerify(token, this.jwks, {
        issuer: APPLE_ISSUER,
        audience,
        algorithms: ['RS256'],
        clockTolerance: 60,
      }));
    } catch (err) {
      throw new AppleAuthError('The Apple ID token does not verify', { cause: err });
    }
    if (claims.nonce !== nonce) throw new AppleAuthError('The Apple ID token nonce does not match');
    if (typeof claims.sub !== 'string' || !claims.sub) {
      throw new AppleAuthError('The Apple ID token has no subject');
    }
    return {
      subject: claims.sub,
      ...(typeof claims.email === 'string' && claims.email ? { email: claims.email } : {}),
      // Apple sends a boolean or the string "true".
      emailVerified: claims.email_verified === true || claims.email_verified === 'true',
    };
  }

  async exchange({ code, nonce, name }: { code: string; nonce: string; name?: AppleName }) {
    const clientId = this.options.serviceId;
    if (!clientId) throw new AppleAuthError('No Services ID configured');
    const body = await this.redeem(code, clientId, this.options.redirectUri);
    if (typeof body.id_token !== 'string') throw new AppleAuthError('Apple sent no ID token');
    return {
      ...(await this.identity(body.id_token, clientId, nonce)),
      ...names(name),
      ...(typeof body.refresh_token === 'string'
        ? { refresh: { clientId, token: body.refresh_token } }
        : {}),
    };
  }

  async verifyNative(input: Parameters<AppleProvider['verifyNative']>[0]) {
    const clientId = this.options.bundleId;
    if (!clientId) throw new AppleAuthError('No bundle ID configured');
    const identity = await this.identity(input.identityToken, clientId, sha256(input.nonce));
    // The identity is already proven; the code only buys the refresh token (for revocation later).
    const body: Record<string, unknown> = input.authorizationCode
      ? await this.redeem(input.authorizationCode, clientId).catch((err: unknown) => {
          logger.warn({ err }, 'Apple authorization code not redeemed');
          return {};
        })
      : {};
    return {
      ...identity,
      ...names(input.name),
      ...(typeof body.refresh_token === 'string'
        ? { refresh: { clientId, token: body.refresh_token } }
        : {}),
    };
  }

  async revoke({ clientId, token }: AppleRefreshToken): Promise<void> {
    await this.post(APPLE_REVOKE_URL, clientId, { token, token_type_hint: 'refresh_token' });
  }
}

/**
 * Development and tests only (refused in production): no Apple at all. The "consent" step sends
 * the browser straight back with a code that carries the identity, by default
 * `apple.kunde@demo.test`, or the `login_hint` email.
 */
export class FakeAppleProvider implements AppleProvider {
  static readonly DEFAULT_EMAIL = 'apple.kunde@demo.test';
  readonly web = true;
  readonly native = true;
  /** What `revoke` was called with (tests). */
  readonly revoked: AppleRefreshToken[] = [];

  constructor(private readonly redirectUri: string) {}

  /** A code (web) or identity token (native, with the hashed nonce) the fake accepts. */
  static code(identity: Partial<AppleIdentity>, nonce: string): string {
    const email = 'email' in identity ? identity.email : FakeAppleProvider.DEFAULT_EMAIL;
    const full = {
      subject: identity.subject ?? `fake-apple-${(email ?? '').toLowerCase()}`,
      emailVerified: true,
      ...identity,
      ...(email ? { email } : {}),
      nonce,
    };
    return `fake.${Buffer.from(JSON.stringify(full)).toString('base64url')}`;
  }

  authorizationUrl(input: { state: string; nonce: string; loginHint?: string }): string {
    const url = new URL(this.redirectUri);
    url.search = new URLSearchParams({
      state: input.state,
      code: FakeAppleProvider.code(
        {
          email: input.loginHint || FakeAppleProvider.DEFAULT_EMAIL,
          givenName: 'Apple',
          familyName: 'Kunde',
        },
        input.nonce,
      ),
    }).toString();
    return url.toString();
  }

  private parse(value: string, nonce: string): AppleIdentity {
    if (!value.startsWith('fake.')) throw new AppleAuthError('Not a fake Apple code');
    let parsed: AppleIdentity & { nonce?: string };
    try {
      parsed = JSON.parse(Buffer.from(value.slice(5), 'base64url').toString('utf8'));
    } catch {
      throw new AppleAuthError('Not a fake Apple code');
    }
    if (parsed.nonce !== nonce) throw new AppleAuthError('The fake ID token nonce does not match');
    const { nonce: _nonce, ...identity } = parsed;
    return {
      ...identity,
      refresh: { clientId: 'fake', token: `fake-refresh-${identity.subject}` },
    };
  }

  async exchange({ code, nonce, name }: { code: string; nonce: string; name?: AppleName }) {
    return { ...this.parse(code, nonce), ...names(name) };
  }

  async verifyNative(input: Parameters<AppleProvider['verifyNative']>[0]) {
    return { ...this.parse(input.identityToken, sha256(input.nonce)), ...names(input.name) };
  }

  async revoke(refresh: AppleRefreshToken): Promise<void> {
    this.revoked.push(refresh);
  }
}

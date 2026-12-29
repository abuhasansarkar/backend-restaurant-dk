import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';

/**
 * "Sign in with Google" (F02 §13): OpenID Connect authorization code flow with PKCE. The browser
 * goes to Google and back to our callback; the API swaps the code for an ID token, server to
 * server, and verifies it (signature, issuer, audience, expiry, nonce) before trusting any claim.
 */

/** Who Google says signed in. `subject` (Google `sub`) is the stable id; the email can change. */
export interface GoogleIdentity {
  subject: string;
  email: string;
  emailVerified: boolean;
  givenName?: string;
  familyName?: string;
  name?: string;
}

export interface AuthorizationRequest {
  state: string;
  nonce: string;
  /** base64url(SHA-256(code verifier)). */
  codeChallenge: string;
  /** Pre-fills the Google account chooser. */
  loginHint?: string;
}

export interface GoogleProvider {
  /** Where to send the browser. */
  authorizationUrl(request: AuthorizationRequest): string;
  /** Swaps the callback's code for the verified identity; throws GoogleAuthError when refused. */
  exchange(input: { code: string; codeVerifier: string; nonce: string }): Promise<GoogleIdentity>;
}

/** Google refused the code or sent a token that does not verify. */
export class GoogleAuthError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'GoogleAuthError';
  }
}

export const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];

export interface GoogleOidcOptions {
  clientId: string;
  clientSecret: string;
  /** Our callback, exactly as registered in Google Cloud ("Authorized redirect URIs"). */
  redirectUri: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
  /** Tests pass local keys; production fetches (and caches) Google's published keys. */
  jwks?: JWTVerifyGetKey;
}

function identityFrom(claims: Record<string, unknown>): GoogleIdentity {
  const str = (key: string) => {
    const value = claims[key];
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
  };
  const subject = str('sub');
  const email = str('email');
  if (!subject || !email) throw new GoogleAuthError('The ID token has no subject or email');
  return {
    subject,
    email,
    // Google sends a boolean; very old tokens used the string "true".
    emailVerified: claims.email_verified === true || claims.email_verified === 'true',
    ...(str('given_name') ? { givenName: str('given_name')! } : {}),
    ...(str('family_name') ? { familyName: str('family_name')! } : {}),
    ...(str('name') ? { name: str('name')! } : {}),
  };
}

export class GoogleOidcProvider implements GoogleProvider {
  private readonly fetchImpl: typeof fetch;
  private readonly jwks: JWTVerifyGetKey;

  constructor(private readonly options: GoogleOidcOptions) {
    this.fetchImpl = options.fetch ?? fetch;
    this.jwks = options.jwks ?? createRemoteJWKSet(new URL(GOOGLE_JWKS_URL));
  }

  authorizationUrl({ state, nonce, codeChallenge, loginHint }: AuthorizationRequest): string {
    const url = new URL(GOOGLE_AUTH_URL);
    url.search = new URLSearchParams({
      client_id: this.options.clientId,
      redirect_uri: this.options.redirectUri,
      response_type: 'code',
      scope: 'openid email profile',
      state,
      nonce,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      // Always show the account chooser, so a shared computer does not sign in the last person.
      prompt: 'select_account',
      ...(loginHint ? { login_hint: loginHint } : {}),
    }).toString();
    return url.toString();
  }

  async exchange({
    code,
    codeVerifier,
    nonce,
  }: {
    code: string;
    codeVerifier: string;
    nonce: string;
  }): Promise<GoogleIdentity> {
    let response: Response;
    try {
      response = await this.fetchImpl(GOOGLE_TOKEN_URL, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: new URLSearchParams({
          code,
          code_verifier: codeVerifier,
          client_id: this.options.clientId,
          client_secret: this.options.clientSecret,
          redirect_uri: this.options.redirectUri,
          grant_type: 'authorization_code',
        }),
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 10_000),
      });
    } catch (err) {
      throw new GoogleAuthError('Google token endpoint unreachable', { cause: err });
    }
    const body = (await response.json().catch(() => ({}))) as {
      id_token?: unknown;
      error?: unknown;
    };
    if (!response.ok || typeof body.id_token !== 'string') {
      // e.g. invalid_grant (code used twice or expired), invalid_client (wrong secret).
      const reason = typeof body.error === 'string' ? body.error : `HTTP ${response.status}`;
      throw new GoogleAuthError(`Google refused the code: ${reason}`);
    }

    let claims: Record<string, unknown>;
    try {
      ({ payload: claims } = await jwtVerify(body.id_token, this.jwks, {
        issuer: GOOGLE_ISSUERS,
        audience: this.options.clientId,
        algorithms: ['RS256'],
        clockTolerance: 60,
      }));
    } catch (err) {
      throw new GoogleAuthError('The Google ID token does not verify', { cause: err });
    }
    if (claims.nonce !== nonce)
      throw new GoogleAuthError('The Google ID token nonce does not match');
    return identityFrom(claims);
  }
}

/**
 * Development and tests only (refused in production): no Google at all. The "consent" step sends
 * the browser straight back to the callback with a code that carries the identity, by default
 * `google.kunde@demo.test`, or the `login_hint` email.
 */
export class FakeGoogleProvider implements GoogleProvider {
  static readonly DEFAULT_EMAIL = 'google.kunde@demo.test';

  constructor(private readonly redirectUri: string) {}

  /** A code the fake accepts: the identity and nonce, base64url JSON. */
  static code(identity: Partial<GoogleIdentity> & { email: string }, nonce: string): string {
    const full: GoogleIdentity = {
      subject: identity.subject ?? `fake-${identity.email.toLowerCase()}`,
      emailVerified: identity.emailVerified ?? true,
      givenName: identity.givenName ?? 'Google',
      familyName: identity.familyName ?? 'Kunde',
      ...identity,
    };
    return `fake.${Buffer.from(JSON.stringify({ ...full, nonce })).toString('base64url')}`;
  }

  authorizationUrl({ state, nonce, loginHint }: AuthorizationRequest): string {
    const url = new URL(this.redirectUri);
    url.search = new URLSearchParams({
      state,
      code: FakeGoogleProvider.code(
        { email: loginHint || FakeGoogleProvider.DEFAULT_EMAIL },
        nonce,
      ),
    }).toString();
    return url.toString();
  }

  async exchange({
    code,
    nonce,
  }: {
    code: string;
    codeVerifier: string;
    nonce: string;
  }): Promise<GoogleIdentity> {
    if (!code.startsWith('fake.')) throw new GoogleAuthError('Not a fake Google code');
    let parsed: GoogleIdentity & { nonce?: string };
    try {
      parsed = JSON.parse(Buffer.from(code.slice(5), 'base64url').toString('utf8'));
    } catch {
      throw new GoogleAuthError('Not a fake Google code');
    }
    if (parsed.nonce !== nonce) throw new GoogleAuthError('The fake ID token nonce does not match');
    const { nonce: _nonce, ...identity } = parsed;
    return identity;
  }
}

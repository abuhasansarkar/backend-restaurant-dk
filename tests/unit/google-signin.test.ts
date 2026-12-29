import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadEnv } from '../../src/config/env.js';
import { createGoogleProvider, googleRedirectUri } from '../../src/config/providers.js';
import {
  FakeGoogleProvider,
  GOOGLE_TOKEN_URL,
  GoogleAuthError,
  GoogleOidcProvider,
} from '../../src/integrations/oauth/google-provider.js';
import { createTokenService } from '../../src/services/token.service.js';
import { googleStartQuery, returnPath } from '../../src/validators/auth.validators.js';

const CLIENT_ID = 'client-123.apps.googleusercontent.com';
const REDIRECT = 'https://api.example.dk/api/v1/auth/google/callback';

let privateKey: CryptoKey;
let jwk: JWK;

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  privateKey = pair.privateKey;
  jwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256' };
});

function idToken(claims: Record<string, unknown>, opts: { aud?: string; iss?: string } = {}) {
  return new SignJWT({ email_verified: true, nonce: 'n-1', ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(opts.iss ?? 'https://accounts.google.com')
    .setAudience(opts.aud ?? CLIENT_ID)
    .setSubject('1098765')
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(privateKey);
}

/** A provider whose token endpoint answers with `answer`; records what was sent. */
function provider(answer: () => Promise<{ status?: number; body: unknown }>) {
  const sent: { url: string; body: URLSearchParams }[] = [];
  const google = new GoogleOidcProvider({
    clientId: CLIENT_ID,
    clientSecret: 'secret',
    redirectUri: REDIRECT,
    jwks: createLocalJWKSet({ keys: [jwk] }),
    fetch: (async (url: string, init: RequestInit) => {
      sent.push({ url, body: init.body as URLSearchParams });
      const { status = 200, body } = await answer();
      return new Response(JSON.stringify(body), { status });
    }) as unknown as typeof fetch,
  });
  return { google, sent };
}

describe('GoogleOidcProvider', () => {
  it('builds the authorization URL with PKCE, nonce and the account chooser', () => {
    const { google } = provider(async () => ({ body: {} }));
    const url = new URL(
      google.authorizationUrl({ state: 's', nonce: 'n', codeChallenge: 'c', loginHint: 'a@b.dk' }),
    );
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT,
      response_type: 'code',
      scope: 'openid email profile',
      state: 's',
      nonce: 'n',
      code_challenge: 'c',
      code_challenge_method: 'S256',
      prompt: 'select_account',
      login_hint: 'a@b.dk',
    });
  });

  it('swaps the code (with the PKCE verifier) for a verified identity', async () => {
    const token = await idToken({ email: 'anna@gmail.com', given_name: 'Anna', name: 'Anna L' });
    const { google, sent } = provider(async () => ({ body: { id_token: token } }));
    const identity = await google.exchange({ code: 'abc', codeVerifier: 'v', nonce: 'n-1' });
    expect(identity).toEqual({
      subject: '1098765',
      email: 'anna@gmail.com',
      emailVerified: true,
      givenName: 'Anna',
      name: 'Anna L',
    });
    expect(sent[0]!.url).toBe(GOOGLE_TOKEN_URL);
    expect(Object.fromEntries(sent[0]!.body)).toMatchObject({
      code: 'abc',
      code_verifier: 'v',
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT,
      grant_type: 'authorization_code',
    });
  });

  it('accepts the short issuer and a string email_verified', async () => {
    const token = await idToken(
      { email: 'a@b.dk', email_verified: 'true' },
      { iss: 'accounts.google.com' },
    );
    const { google } = provider(async () => ({ body: { id_token: token } }));
    expect(
      (await google.exchange({ code: 'c', codeVerifier: 'v', nonce: 'n-1' })).emailVerified,
    ).toBe(true);
  });

  it.each([
    ['another audience', () => idToken({ email: 'a@b.dk' }, { aud: 'someone-else' })],
    ['another issuer', () => idToken({ email: 'a@b.dk' }, { iss: 'https://evil.example' })],
    ['another nonce', () => idToken({ email: 'a@b.dk', nonce: 'n-2' })],
    ['no email', () => idToken({})],
  ])('refuses an ID token with %s', async (_label, make) => {
    const token = await make();
    const { google } = provider(async () => ({ body: { id_token: token } }));
    await expect(google.exchange({ code: 'c', codeVerifier: 'v', nonce: 'n-1' })).rejects.toThrow(
      GoogleAuthError,
    );
  });

  it('refuses a token signed with another key', async () => {
    const other = await generateKeyPair('RS256');
    const forged = await new SignJWT({ email: 'a@b.dk', email_verified: true, nonce: 'n-1' })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer('https://accounts.google.com')
      .setAudience(CLIENT_ID)
      .setSubject('1')
      .setExpirationTime('5m')
      .sign(other.privateKey);
    const { google } = provider(async () => ({ body: { id_token: forged } }));
    await expect(google.exchange({ code: 'c', codeVerifier: 'v', nonce: 'n-1' })).rejects.toThrow(
      GoogleAuthError,
    );
  });

  it('reports what Google refused', async () => {
    const { google } = provider(async () => ({ status: 400, body: { error: 'invalid_grant' } }));
    await expect(google.exchange({ code: 'c', codeVerifier: 'v', nonce: 'n' })).rejects.toThrow(
      /invalid_grant/,
    );
  });
});

describe('FakeGoogleProvider', () => {
  it('round-trips an identity through its code and checks the nonce', async () => {
    const fake = new FakeGoogleProvider(REDIRECT);
    const url = new URL(fake.authorizationUrl({ state: 's', nonce: 'n', codeChallenge: 'c' }));
    expect(url.origin + url.pathname).toBe(REDIRECT);
    const code = url.searchParams.get('code')!;
    expect((await fake.exchange({ code, codeVerifier: 'v', nonce: 'n' })).email).toBe(
      FakeGoogleProvider.DEFAULT_EMAIL,
    );
    await expect(fake.exchange({ code, codeVerifier: 'v', nonce: 'x' })).rejects.toThrow(
      GoogleAuthError,
    );
  });
});

describe('OAuth state token', () => {
  it('signs and verifies, and is not accepted as another kind of token', async () => {
    const tokens = createTokenService('a-test-secret-that-is-at-least-32-characters');
    const signed = await tokens.signOAuthState({
      state: 's',
      nonce: 'n',
      verifier: 'v',
      locale: 'en',
      next: '/cart',
    });
    expect(await tokens.verifyOAuthState(signed)).toEqual({
      state: 's',
      nonce: 'n',
      verifier: 'v',
      locale: 'en',
      next: '/cart',
    });
    expect(await tokens.verifyAccess(signed)).toBeNull();
    expect(await tokens.verifyOAuthState(`${signed}x`)).toBeNull();
  });
});

describe('return path', () => {
  it.each(['/', '/cart', '/r/demo-pizzeria?x=1#top', '/en/orders/123'])('accepts %s', (path) => {
    expect(returnPath.safeParse(path).success).toBe(true);
  });
  it.each(['//evil.dk', '/\\evil.dk', 'https://evil.dk', 'cart', '/a b', ''])(
    'refuses %s',
    (path) => {
      expect(returnPath.safeParse(path).success).toBe(false);
    },
  );
  it('drops bad optional start parameters instead of failing', () => {
    expect(googleStartQuery.parse({ locale: 'fr', next: '//x', login_hint: 'nope' })).toEqual({
      locale: 'da',
    });
  });
});

describe('Google sign-in configuration', () => {
  const base = {
    DATABASE_URL: 'postgres://u:p@localhost:5433/db',
    REDIS_URL: 'redis://localhost:6379',
    JWT_ACCESS_SECRET: 'a-test-secret-that-is-at-least-32-characters',
    DATA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
  };

  it('is off by default', () => {
    expect(createGoogleProvider(loadEnv(base))).toBeUndefined();
  });

  it('needs the client id and secret for real Google', () => {
    expect(() => loadEnv({ ...base, GOOGLE_SIGNIN_PROVIDER: 'google' })).toThrow(
      /GOOGLE_CLIENT_ID.*\n.*GOOGLE_CLIENT_SECRET/,
    );
    const env = loadEnv({
      ...base,
      GOOGLE_SIGNIN_PROVIDER: 'google',
      GOOGLE_CLIENT_ID: CLIENT_ID,
      GOOGLE_CLIENT_SECRET: 'secret',
      API_PUBLIC_URL: 'https://api.example.dk/',
    });
    expect(googleRedirectUri(env)).toBe(REDIRECT);
    expect(createGoogleProvider(env)).toBeInstanceOf(GoogleOidcProvider);
  });

  it('refuses the fake in production', () => {
    expect(() =>
      loadEnv({
        ...base,
        NODE_ENV: 'production',
        GOOGLE_SIGNIN_PROVIDER: 'fake',
      }),
    ).toThrow(/GOOGLE_SIGNIN_PROVIDER: the fake Google sign-in cannot be used in production/);
  });
});

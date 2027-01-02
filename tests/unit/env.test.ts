import { describe, expect, it } from 'vitest';
import { authConfigFromEnv, cookieDomainProblem } from '../../src/config/app-config.js';
import { InvalidEnvironmentError, loadEnv } from '../../src/config/env.js';

const valid = {
  DATABASE_URL: 'postgres://u:p@localhost:5433/db',
  REDIS_URL: 'redis://localhost:6379',
  JWT_ACCESS_SECRET: 'a-test-secret-that-is-at-least-32-characters',
  DATA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
};

describe('loadEnv', () => {
  it('applies defaults', () => {
    const env = loadEnv(valid);
    expect(env.PORT).toBe(4000);
    expect(env.NODE_ENV).toBe('development');
    expect(env.CORS_ORIGINS).toEqual(['http://localhost:3000']);
    expect(env.API_DOCS_ENABLED).toBe(false);
    expect(env.SENTRY_DSN).toBeUndefined();
  });

  it('parses lists, numbers and booleans', () => {
    const env = loadEnv({
      ...valid,
      PORT: '8080',
      CORS_ORIGINS: 'https://a.dk, https://b.dk ,',
      API_DOCS_ENABLED: 'true',
      TRUST_PROXY: '1',
      SENTRY_DSN: '',
    });
    expect(env.PORT).toBe(8080);
    expect(env.CORS_ORIGINS).toEqual(['https://a.dk', 'https://b.dk']);
    expect(env.API_DOCS_ENABLED).toBe(true);
    expect(env.TRUST_PROXY).toBe(1);
    expect(env.SENTRY_DSN).toBeUndefined();
  });

  it('refuses to start with missing or invalid values', () => {
    expect(() => loadEnv({})).toThrow(InvalidEnvironmentError);
    expect(() => loadEnv({ ...valid, DATABASE_URL: 'mysql://x' })).toThrow(/DATABASE_URL/);
    expect(() => loadEnv({ ...valid, PORT: 'abc' })).toThrow(/PORT/);
  });

  it('allows DEV_SKIP_ADMIN_TOTP only outside production', () => {
    expect(loadEnv(valid).DEV_SKIP_ADMIN_TOTP).toBe(false);
    expect(loadEnv({ ...valid, DEV_SKIP_ADMIN_TOTP: 'true' }).DEV_SKIP_ADMIN_TOTP).toBe(true);
    expect(() =>
      loadEnv({ ...valid, NODE_ENV: 'production', DEV_SKIP_ADMIN_TOTP: 'true' }),
    ).toThrow(/DEV_SKIP_ADMIN_TOTP/);
  });

  it('allows DEV_SKIP_PHONE_OTP only outside production', () => {
    expect(loadEnv(valid).DEV_SKIP_PHONE_OTP).toBe(false);
    const dev = loadEnv({ ...valid, DEV_SKIP_PHONE_OTP: 'true' });
    expect(authConfigFromEnv(dev).skipPhoneOtp).toBe(true);
    // Refused at start, and ignored even if that check were bypassed.
    expect(() => loadEnv({ ...valid, NODE_ENV: 'production', DEV_SKIP_PHONE_OTP: 'true' })).toThrow(
      /DEV_SKIP_PHONE_OTP/,
    );
    expect(authConfigFromEnv({ ...dev, NODE_ENV: 'production' }).skipPhoneOtp).toBe(false);
  });
});

describe('cookieDomainProblem', () => {
  const urls = (api: string, domain?: string) => ({
    APP_PUBLIC_URL: 'https://shop.example.dk',
    API_PUBLIC_URL: api,
    COOKIE_DOMAIN: domain,
  });

  it('accepts one shared address, or a parent domain of both', () => {
    expect(cookieDomainProblem(loadEnv(valid))).toBeNull();
    expect(cookieDomainProblem(urls('https://shop.example.dk'))).toBeNull();
    expect(cookieDomainProblem(urls('https://api.example.dk', '.example.dk'))).toBeNull();
    expect(cookieDomainProblem(urls('https://api.example.dk', 'example.dk'))).toBeNull();
  });

  it.each([undefined, '.api.example.dk', '.other.dk', 'ample.dk'])(
    'reports an API on its own subdomain with COOKIE_DOMAIN %s',
    (domain) => {
      expect(cookieDomainProblem(urls('https://api.example.dk', domain))).toMatch(/COOKIE_DOMAIN/);
    },
  );
});

describe('production configuration', () => {
  const production = {
    ...valid,
    NODE_ENV: 'production',
    APP_PUBLIC_URL: 'https://example.dk',
    API_PUBLIC_URL: 'https://example.dk',
    CORS_ORIGINS: 'https://example.dk',
    SMTP_URL: 'smtp://user:pass@mail.example.dk:587?requireTLS=true',
    EMAIL_FROM: 'Example <no-reply@example.dk>',
    EMAIL_LEGAL_FOOTER: 'Example ApS|CVR 12345678|Testvej 1',
    SALES_INBOX_EMAIL: 'sales@example.dk',
    SMS_PROVIDER: 'gatewayapi',
    GATEWAYAPI_TOKEN: 'token',
    ADDRESS_PROVIDER: 'dawa-compatible',
    ADDRESS_API_URL: 'https://address.example.dk',
    S3_BUCKET: 'bucket',
    MEDIA_PUBLIC_BASE_URL: 'https://cdn.example.dk',
  };

  it('accepts a complete configuration', () => {
    expect(loadEnv(production).NODE_ENV).toBe('production');
    expect(loadEnv({ ...production, SMTP_URL: 'smtps://u:p@mail.example.dk:465' })).toBeDefined();
  });

  it.each([
    ['JWT_ACCESS_SECRET', 'change-me-to-a-long-random-secret-at-least-32-chars'],
    ['APP_PUBLIC_URL', 'http://example.dk'],
    ['API_PUBLIC_URL', undefined],
    ['CORS_ORIGINS', undefined],
    ['CORS_ORIGINS', '*'],
    ['CORS_ORIGINS', 'https://example.dk/'],
    ['EMAIL_FROM', undefined],
    ['EMAIL_LEGAL_FOOTER', undefined],
    ['SALES_INBOX_EMAIL', undefined],
    ['MEDIA_PUBLIC_BASE_URL', 'http://cdn.example.dk'],
    ['MEDIA_PUBLIC_BASE_URL', 'https://pub-123.r2.dev'],
    ['MEDIA_PUBLIC_BASE_URL', 'https://account.r2.cloudflarestorage.com/media'],
  ])('refuses an unsafe or left-over %s (%s)', (key, value) => {
    expect(() => loadEnv({ ...production, [key]: value })).toThrow(new RegExp(`- ${key}:`));
  });

  const refused = (change: Record<string, string | undefined>) => {
    try {
      loadEnv({ ...production, ...change });
      return [];
    } catch (err) {
      return [...(err as Error).message.matchAll(/- ([A-Z0-9_]+):/g)].map((m) => m[1]);
    }
  };

  it('takes the SMTP login as plain values, and only sends mail over TLS', () => {
    const login = { SMTP_HOST: 'smtp.example', SMTP_USER: 'a@b.dk', SMTP_PASSWORD: 'p@ss:/#%w' };
    const env = loadEnv({ ...production, SMTP_URL: '', ...login, SMTP_PORT: '' });
    expect(env).toMatchObject({ ...login, SMTP_PORT: 465 });
    expect(refused({ SMTP_URL: '' })).toEqual(['SMTP_HOST']);
    expect(refused({ SMTP_URL: 'smtp://user:pass@mail.example.dk:587' })).toEqual(['SMTP_HOST']);
    expect(refused({ ...login, SMTP_PASSWORD: '' })).toEqual(['SMTP_PASSWORD']);
    expect(refused({ ...login, SMTP_USER: '' })).toEqual(['SMTP_USER']);
  });

  it('Cloudflare R2 needs a private and a public bucket and its keys', () => {
    const r2 = {
      S3_ENDPOINT: 'https://account.eu.r2.cloudflarestorage.com',
      S3_BUCKET: 'dk-private',
      S3_PUBLIC_BUCKET: 'dk-media',
      S3_ACCESS_KEY_ID: 'id',
      S3_SECRET_ACCESS_KEY: 'secret',
    };
    expect(refused(r2)).toEqual([]);
    expect(refused({ ...r2, S3_PUBLIC_BUCKET: '' })).toEqual(['S3_PUBLIC_BUCKET']);
    expect(refused({ ...r2, S3_PUBLIC_BUCKET: 'dk-private' })).toEqual(['S3_PUBLIC_BUCKET']);
    expect(refused({ ...r2, S3_SECRET_ACCESS_KEY: '' })).toEqual(['S3_SECRET_ACCESS_KEY']);
  });
});

it('refuses live Connect in development or with mixed credentials', () => {
  const live = {
    STRIPE_LIVE_ENABLED: 'true',
    STRIPE_LIVE_KEY: 'sk_live_local_fixture_only',
    STRIPE_LIVE_WEBHOOK_SECRET: 'whsec_test_fixture',
  };
  expect(() => loadEnv({ ...valid, ...live })).toThrow(/STRIPE_LIVE_ENABLED/);
  expect(() =>
    loadEnv({ ...valid, ...live, NODE_ENV: 'production', STRIPE_TEST_KEY: 'sk_test_fixture_only' }),
  ).toThrow(/STRIPE_LIVE_ENABLED/);
  expect(loadEnv(valid).STRIPE_LIVE_ENABLED).toBe(false);
});

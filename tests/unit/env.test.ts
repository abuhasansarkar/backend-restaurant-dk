import { describe, expect, it } from 'vitest';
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

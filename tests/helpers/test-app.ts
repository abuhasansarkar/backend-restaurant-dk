import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { RedisContainer, type StartedRedisContainer } from '@testcontainers/redis';
import type { Express } from 'express';
import type { AppDeps } from '../../src/app-deps.js';
import { createApp } from '../../src/app.js';
import type { AppConfig } from '../../src/config/app-config.js';
import { createDb, createPool } from '../../src/config/db.js';
import { createApiRedis } from '../../src/config/redis.js';
import { runMigrations } from '../../src/db/migrate.js';
import { FakeAddressProvider } from '../../src/integrations/address/fake-address-provider.js';
import { FakeCvrProvider } from '../../src/integrations/cvr/cvr-provider.js';
import { NoopBreachChecker } from '../../src/integrations/passwords/breach-checker.js';
import { MemoryMailer } from '../../src/integrations/email/mailer.js';
import { RecordingPushProvider } from '../../src/integrations/push/push-provider.js';
import { ConsoleSmsProvider } from '../../src/integrations/sms/sms-provider.js';
import {
  SandboxTerminalProvider,
  TerminalProviders,
} from '../../src/integrations/pos/terminal-provider.js';
import {
  PaymentProviders,
  SandboxPaymentProvider,
} from '../../src/integrations/payments/payment-provider.js';
import {
  MemoryObjectStorage,
  type ObjectStorage,
} from '../../src/integrations/storage/object-storage.js';

export const POSTGIS_IMAGE = 'postgis/postgis:17-3.5';
export const REDIS_IMAGE = 'redis:7-alpine';

export const TEST_ENCRYPTION_KEY = randomBytes(32);
/** F24: the sandbox terminal adapter (provider "default") signs webhooks with this. */
export const TEST_POS_SECRET = 'test-terminal-webhook-secret';
/** F25: the sandbox PSP (provider "default") signs webhooks with this. */
export const TEST_PAYMENTS_SECRET = 'test-payments-webhook-secret';

export const testConfig = (overrides: Partial<AppConfig> = {}): AppConfig => ({
  nodeEnv: 'test',
  corsOrigins: ['http://localhost:3000'],
  trustProxy: 0,
  apiDocsEnabled: true,
  rateLimit: { points: 10_000, durationSeconds: 60 },
  auth: {
    accessTokenSecret: 'test-secret-that-is-long-enough-for-hs256-signing',
    encryptionKey: TEST_ENCRYPTION_KEY,
    cookieSecure: false,
    appPublicUrl: 'http://localhost:3000',
  },
  emailLegalFooter: ['Restaurant DK ApS', 'CVR 12345678', 'Testvej 1, 1000 København K'],
  ...overrides,
});

export interface TestInfra {
  deps: Omit<AppDeps, 'config'> & {
    sms: ConsoleSmsProvider;
    address: FakeAddressProvider;
    mailer: MemoryMailer;
    push: RecordingPushProvider;
    pos: TerminalProviders;
    posSandbox: SandboxTerminalProvider;
    payments: PaymentProviders;
    paymentsSandbox: SandboxPaymentProvider;
  };
  makeApp: (config?: Partial<AppConfig>, overrides?: Partial<Omit<AppDeps, 'config'>>) => Express;
  pgContainer: StartedPostgreSqlContainer;
  redisContainer: StartedRedisContainer;
  stop: () => Promise<void>;
}

/** Starts real PostGIS + Redis containers, runs all migrations, and returns app factories. */
export async function startTestInfra(): Promise<TestInfra> {
  const [pgContainer, redisContainer] = await Promise.all([
    new PostgreSqlContainer(POSTGIS_IMAGE).start(),
    new RedisContainer(REDIS_IMAGE).start(),
  ]);

  const pool = createPool(pgContainer.getConnectionUri(), 10);
  const db = createDb(pool);
  await runMigrations(db);
  const redis = createApiRedis(redisContainer.getConnectionUrl(), 'test');
  await once(redis, 'ready');
  const posSandbox = new SandboxTerminalProvider('default', TEST_POS_SECRET);
  const paymentsSandbox = new SandboxPaymentProvider('default', TEST_PAYMENTS_SECRET, {
    ledger: true,
  });
  const deps = {
    pool,
    db,
    redis,
    sms: new ConsoleSmsProvider('Test'),
    breachChecker: new NoopBreachChecker(),
    cvr: new FakeCvrProvider(),
    storage: new MemoryObjectStorage() as ObjectStorage,
    address: new FakeAddressProvider(),
    mailer: new MemoryMailer(),
    push: new RecordingPushProvider(),
    pos: new TerminalProviders([posSandbox]),
    posSandbox,
    payments: new PaymentProviders([paymentsSandbox]),
    paymentsSandbox,
  };

  return {
    deps,
    pgContainer,
    redisContainer,
    makeApp: (config, overrides) =>
      createApp({ ...deps, ...overrides, config: testConfig(config) }),
    stop: async () => {
      await redis.quit();
      await pool.end();
      await Promise.all([pgContainer.stop(), redisContainer.stop()]);
    },
  };
}

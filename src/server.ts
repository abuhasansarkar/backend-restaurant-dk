import 'dotenv/config';
import './instrument.js';
import { createServer } from 'node:http';
import { createApp } from './app.js';
import { appConfigFromEnv, cookieDomainProblem } from './config/app-config.js';
import { createDb, createPool } from './config/db.js';
import { loadEnv } from './config/env.js';
import { logger } from './config/logger.js';
import {
  createBreachChecker,
  createAddressProvider,
  createCvrProvider,
  createMailer,
  createObjectStorage,
  createPushProvider,
  createSmsProvider,
  createTerminalProviders,
  createAppleProvider,
  createGoogleProvider,
  createPaymentProviders,
} from './config/providers.js';
import { createApiRedis } from './config/redis.js';
import { warnIfNotMigrated } from './db/migrate.js';
import { attachRealtime } from './realtime/socket.js';
import { createAccessService } from './services/access.service.js';
import { createTokenService } from './services/token.service.js';
import { onShutdown } from './utils/shutdown.js';

const env = loadEnv();
const pool = createPool(env.DATABASE_URL, env.DATABASE_POOL_MAX);
const db = createDb(pool);
const redis = createApiRedis(env.REDIS_URL);

const config = appConfigFromEnv(env);
const app = createApp({
  config,
  pool,
  db,
  redis,
  sms: createSmsProvider(env),
  breachChecker: createBreachChecker(env),
  cvr: createCvrProvider(env),
  storage: createObjectStorage(env),
  address: createAddressProvider(env),
  mailer: createMailer(env),
  push: createPushProvider(env),
  pos: createTerminalProviders(env),
  payments: createPaymentProviders(env),
  google: createGoogleProvider(env),
  apple: createAppleProvider(env),
});
const server = createServer(app);
server.keepAliveTimeout = 65_000; // longer than typical load balancer idle timeout
server.headersTimeout = 66_000;

// Real-time order updates (F14): Socket.IO on /socket.io, namespace /rt.
const io = attachRealtime(server, {
  db,
  redis,
  tokens: createTokenService(config.auth.accessTokenSecret),
  access: createAccessService({ db, redis }),
  origins: config.corsOrigins,
});

server.listen({ port: env.PORT, host: env.HOST }, () => {
  logger.info({ port: env.PORT, env: env.NODE_ENV }, 'API listening');
  const cookieProblem = cookieDomainProblem(env);
  if (cookieProblem) logger.error(`Sign-in will fail on the website: ${cookieProblem}`);
  void warnIfNotMigrated(pool, logger);
});

onShutdown(async () => {
  await io.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
  await redis.quit();
});

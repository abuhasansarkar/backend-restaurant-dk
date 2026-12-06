import 'dotenv/config';
import './instrument.js';
import { createServer } from 'node:http';
import { createApp } from './app.js';
import { appConfigFromEnv } from './config/app-config.js';
import { createDb, createPool } from './config/db.js';
import { loadEnv } from './config/env.js';
import { logger } from './config/logger.js';
import {
  createBreachChecker,
  createAddressProvider,
  createCvrProvider,
  createObjectStorage,
  createSmsProvider,
} from './config/providers.js';
import { createRedis } from './config/redis.js';
import { onShutdown } from './utils/shutdown.js';

const env = loadEnv();
const pool = createPool(env.DATABASE_URL, env.DATABASE_POOL_MAX);
const db = createDb(pool);
const redis = createRedis(env.REDIS_URL, 'restaurant-dk-api');

const app = createApp({
  config: appConfigFromEnv(env),
  pool,
  db,
  redis,
  sms: createSmsProvider(env),
  breachChecker: createBreachChecker(env),
  cvr: createCvrProvider(env),
  storage: createObjectStorage(env),
  address: createAddressProvider(env),
});
const server = createServer(app);
server.keepAliveTimeout = 65_000; // longer than typical load balancer idle timeout
server.headersTimeout = 66_000;

server.listen(env.PORT, () => {
  logger.info({ port: env.PORT, env: env.NODE_ENV }, 'API listening');
});

onShutdown(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
  await redis.quit();
});

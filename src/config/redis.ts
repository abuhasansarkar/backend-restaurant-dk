import { Redis, type RedisOptions } from 'ioredis';
import { logger } from './logger.js';

/** Commands wait for the connection to come back (queues, Socket.IO subscriptions). */
export const WAIT_FOR_REDIS = { enableOfflineQueue: true, commandTimeout: undefined } as const;

/** For the worker: BullMQ requires `maxRetriesPerRequest: null`. */
export function createRedis(
  url: string,
  connectionName = 'restaurant-dk',
  options: RedisOptions = {},
): Redis {
  const redis = new Redis(url, {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
    connectionName,
    ...options,
  });
  redis.on('error', (err) => logger.warn({ err, connectionName }, 'Redis connection error'));
  return redis;
}

/**
 * For the API (cache, rate limits): while Redis is down a command fails at once instead of waiting
 * for the connection, so requests fall back or answer 503 rather than hang.
 */
export function createApiRedis(url: string, connectionName = 'restaurant-dk-api'): Redis {
  return createRedis(url, connectionName, { enableOfflineQueue: false, commandTimeout: 2_000 });
}

import { Redis } from 'ioredis';

/**
 * BullMQ requires `maxRetriesPerRequest: null`. We use the same settings for all connections so a
 * single helper serves the API (cache, rate limits) and the worker (queues).
 */
export function createRedis(url: string, connectionName = 'restaurant-dk'): Redis {
  return new Redis(url, {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
    connectionName,
  });
}

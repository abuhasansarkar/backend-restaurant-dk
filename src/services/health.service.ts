import type pg from 'pg';
import type { Redis } from 'ioredis';

export type CheckState = 'up' | 'down';

export interface ReadinessReport {
  status: 'ok' | 'degraded';
  checks: { database: CheckState; redis: CheckState };
}

const CHECK_TIMEOUT_MS = 2_000;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

export function createHealthService(deps: { pool: pg.Pool; redis: Redis }) {
  return {
    async readiness(): Promise<ReadinessReport> {
      const [database, redis] = await Promise.allSettled([
        withTimeout(deps.pool.query('select 1'), CHECK_TIMEOUT_MS),
        withTimeout(deps.redis.ping(), CHECK_TIMEOUT_MS),
      ]);
      const checks = {
        database: database.status === 'fulfilled' ? ('up' as const) : ('down' as const),
        redis: redis.status === 'fulfilled' ? ('up' as const) : ('down' as const),
      };
      return {
        status: checks.database === 'up' && checks.redis === 'up' ? 'ok' : 'degraded',
        checks,
      };
    },
  };
}

export type HealthService = ReturnType<typeof createHealthService>;

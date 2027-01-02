import type pg from 'pg';
import type { Redis } from 'ioredis';
import { isMigrated } from '../db/migrate.js';

export type CheckState = 'up' | 'down';

export interface ReadinessReport {
  status: 'ok' | 'degraded';
  /** migrations: every migration of this release has run. */
  checks: { database: CheckState; migrations: CheckState; redis: CheckState };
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
      const [database, migrations, redis] = await Promise.allSettled([
        withTimeout(deps.pool.query('select 1'), CHECK_TIMEOUT_MS),
        withTimeout(isMigrated(deps.pool), CHECK_TIMEOUT_MS),
        withTimeout(deps.redis.ping(), CHECK_TIMEOUT_MS),
      ]);
      const checks = {
        database: database.status === 'fulfilled' ? ('up' as const) : ('down' as const),
        migrations:
          migrations.status === 'fulfilled' && migrations.value
            ? ('up' as const)
            : ('down' as const),
        redis: redis.status === 'fulfilled' ? ('up' as const) : ('down' as const),
      };
      return {
        status: Object.values(checks).every((state) => state === 'up') ? 'ok' : 'degraded',
        checks,
      };
    },
  };
}

export type HealthService = ReturnType<typeof createHealthService>;

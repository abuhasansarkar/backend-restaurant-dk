import pg from 'pg';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from '../models/index.js';
import { logger } from './logger.js';

export type Schema = typeof schema;
export type Db = NodePgDatabase<Schema>;

export function createPool(connectionString: string, max = 10): pg.Pool {
  const pool = new pg.Pool({
    connectionString,
    max,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    application_name: 'restaurant-dk-api',
  });
  // A lost connection (database restart, failover, network) emits 'error', and without a listener
  // that ends the process. The pool replaces the connection; a query in progress rejects as usual.
  // The client needs its own listener: pg-pool removes its one while a client is checked out, so
  // the pool's listener alone does not cover transactions.
  pool.on('connect', (client) => {
    client.on('error', (err) => logger.error({ err }, 'Database connection lost'));
  });
  pool.on('error', () => {
    // Already logged by the client's listener above.
  });
  return pool;
}

export function createDb(pool: pg.Pool): Db {
  return drizzle(pool, { schema });
}

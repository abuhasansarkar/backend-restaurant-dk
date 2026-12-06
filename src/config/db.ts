import pg from 'pg';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from '../models/index.js';

export type Schema = typeof schema;
export type Db = NodePgDatabase<Schema>;

export function createPool(connectionString: string, max = 10): pg.Pool {
  return new pg.Pool({
    connectionString,
    max,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    application_name: 'restaurant-dk-api',
  });
}

export function createDb(pool: pg.Pool): Db {
  return drizzle(pool, { schema });
}

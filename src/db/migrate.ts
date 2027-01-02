import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type pg from 'pg';
import type { Db } from '../config/db.js';
import { getPgErrorCode } from '../utils/errors.js';

/** Works from both src/db (tsx) and dist/db (compiled): the migrations live in <backend>/drizzle. */
export const MIGRATIONS_FOLDER = fileURLToPath(new URL('../../drizzle', import.meta.url));

export async function runMigrations(db: Db, migrationsFolder = MIGRATIONS_FOLDER): Promise<void> {
  await migrate(db, { migrationsFolder });
}

/** When the newest migration of this release was made: drizzle stores the same number per run. */
function newestMigration(migrationsFolder: string): number {
  const journal = JSON.parse(readFileSync(`${migrationsFolder}/meta/_journal.json`, 'utf8')) as {
    entries: { when: number }[];
  };
  return Math.max(0, ...journal.entries.map((entry) => entry.when));
}

/**
 * Has this database had every migration of this release? A database that answers but has no tables
 * (a new server, a wrong DATABASE_URL) fails every request, so /health/ready and the start of both
 * processes ask this. A database that is ahead (after a rollback) counts as migrated.
 */
export async function isMigrated(
  pool: pg.Pool,
  migrationsFolder = MIGRATIONS_FOLDER,
): Promise<boolean> {
  try {
    const { rows } = await pool.query<{ last: string | null }>(
      'select max(created_at) as last from drizzle.__drizzle_migrations',
    );
    return Number(rows[0]?.last ?? 0) >= newestMigration(migrationsFolder);
  } catch (err) {
    const code = getPgErrorCode(err);
    // No journal: never migrated.
    if (code === '42P01' || code === '3F000') return false;
    if (code !== '42501') throw err;
    // The role may not read the journal (db-roles.sql not run again yet): are there tables at all?
    const { rows } = await pool.query<{ found: boolean }>(
      `select to_regclass('public.restaurants') is not null as found`,
    );
    return rows[0]?.found ?? false;
  }
}

/** One clear line in the log at start, instead of "relation … does not exist" on every request. */
export async function warnIfNotMigrated(
  pool: pg.Pool,
  log: { error: (obj: object, msg: string) => void },
): Promise<void> {
  try {
    if (await isMigrated(pool)) return;
    log.error(
      {},
      'The database is missing migrations: run "npm run db:migrate:prod" (after "npm run build") and check DATABASE_URL',
    );
  } catch (err) {
    log.error({ err }, 'Could not check the database migrations');
  }
}

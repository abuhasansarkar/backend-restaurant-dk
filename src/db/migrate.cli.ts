import 'dotenv/config';
import { createDb, createPool } from '../config/db.js';
import { loadEnv } from '../config/env.js';
import { logger } from '../config/logger.js';
import { runMigrations } from './migrate.js';

// Release step: `npm run db:migrate` (dev) or `node dist/db/migrate.cli.js` (production).
const env = loadEnv();
const pool = createPool(env.DATABASE_URL, 1);

try {
  await runMigrations(createDb(pool));
  logger.info('Database migrations applied');
} catch (err) {
  logger.fatal({ err }, 'Database migration failed');
  process.exitCode = 1;
} finally {
  await pool.end();
}

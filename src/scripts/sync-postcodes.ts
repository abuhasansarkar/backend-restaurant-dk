import 'dotenv/config';
import { createDb, createPool } from '../config/db.js';
import { loadEnv } from '../config/env.js';
import { createAddressProvider } from '../config/providers.js';
import { syncPostcodes } from '../services/address.service.js';

/** Refreshes the postcode table from the configured address provider: npm run postcodes:sync */
/* eslint-disable no-console -- CLI output */
const env = loadEnv();
const pool = createPool(env.DATABASE_URL, 1);
try {
  const result = await syncPostcodes(createDb(pool), createAddressProvider(env));
  console.log(`Postcodes: ${result.total} received, ${result.deactivated} deactivated.`);
} catch (err) {
  console.error('Postcode sync failed:', (err as Error).message);
  process.exitCode = 1;
} finally {
  await pool.end();
}

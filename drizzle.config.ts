import 'dotenv/config';
import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/models/index.ts',
  out: './drizzle',
  dbCredentials: {
    url:
      process.env.DATABASE_URL ?? 'postgres://restaurant:restaurant@localhost:5433/restaurant_dk',
  },
  // PostGIS creates its own tables/views (spatial_ref_sys etc.); keep drizzle-kit away from them.
  extensionsFilters: ['postgis'],
  strict: true,
  verbose: true,
});

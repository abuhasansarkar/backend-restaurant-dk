# Restaurant DK backend

The API and the background worker of Restaurant DK: Express 5 (TypeScript), PostgreSQL 17 with PostGIS, Drizzle, Redis and BullMQ. Needs Node.js 24 or newer.

## Structure

```
src/
  server.ts, worker.ts    the two processes: API and background worker
  app.ts                  middlewares → routes → error handler
  config/                 settings (checked at start), database, Redis, logger
  routes/ validators/     URLs and the checks on what comes in
  controllers/ views/     request in, response out
  services/               business rules and transactions
  models/ repositories/   database tables and shared queries
  integrations/           storage, email, SMS, addresses, payments, CVR, sign-in
  jobs/ realtime/         queue jobs, live updates
  middlewares/ utils/     shared helpers
  docs/                   the API documentation (OpenAPI)
  db/                     runs the migrations
  scripts/                tools for the live server
  scripts/dev/            demo data, Postman, local checks (not in the live build)
drizzle/                  database migrations, never edit by hand
deploy/                   launch guide and web server settings
scripts/                  database roles, test and build helpers
tests/                    unit and integration tests
```

## Go live

The full guide, with storage, email, SMS and the first admin, is [deploy/LAUNCH.md](deploy/LAUNCH.md).

```bash
npm ci
npm run build
npm run check:launch -- <settings file>   # which settings are still missing
npm run db:migrate:prod                   # before the new version starts
npm run start                             # API
npm run start:worker                      # worker, always next to the API
```

`dist/` is not in Git, so build on the server, also after every update: `git pull`, `npm ci --include=dev`, `npm run build`, `npm run db:migrate:prod`, then restart both processes. `/health/ready` answers 503 with `"migrations": "down"` when the database is empty or behind.

Copy `.env.production.example` for the settings. With Docker it is one image and three commands: `node dist/server.js`, `node dist/worker.js` and `node dist/db/migrate.cli.js`.

## Work on it locally

```bash
cp .env.example .env
docker compose up -d --wait     # Postgres, Redis, Mailpit, MinIO
npm ci
npm run db:migrate
npm run storage:setup           # once
npm run db:seed:dev             # demo data, never on a live database
npm run dev                     # API on http://localhost:4000, docs at /api/v1/docs
npm run dev:worker              # in a second terminal
```

`npm run infra:local` starts the same containers on other ports, for a computer where the usual ones are taken.

Before a commit: `npm run format:check`, `npm run lint`, `npm run typecheck`, `npm test` (needs Docker). After a change in `src/models`, `npm run db:generate` writes the migration.

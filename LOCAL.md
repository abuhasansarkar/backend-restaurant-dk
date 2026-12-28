# Local Restaurant DK setup

This workstation uses a separate Docker Compose project named restaurant-dk-dev.
The default web and API ports are occupied by another app. Use localhost consistently
for browser links, cookies and redirects.

## Restart after a reboot

Start Docker Desktop. From the backend directory, run:

```powershell
npm run infra:local
npm run db:migrate
npm run dev
```

In another backend terminal, run `npm run dev:worker`. In a frontend terminal, run
`npm run dev:local`. Open http://localhost:3000. Run `npm run check:local` in a
separate backend terminal to check readiness, navigation, the sitemap, storage
and mail delivery to Mailpit. This sends one message to the local inbox.

The existing development database is already seeded. Only on a fresh, empty
development volume, run `npm run storage:setup` and `npm run db:seed:dev -- --e2e`
after migrations. Never reset a shared database. The demo users and TOTP fixtures
are defined in src/scripts/demo-data.ts.

## Configuration for a new checkout

Keep the default .env.example settings except for the following local overrides.
Generate fresh random JWT, encryption and sandbox webhook secrets as described
in .env.example. Keep them in the ignored backend .env file. Use Node 24 or newer
and a Docker Compose release supporting !override.

```dotenv
HOST=127.0.0.1
PORT=4000
APP_PUBLIC_URL=http://localhost:3000
CORS_ORIGINS=http://localhost:3000
API_PUBLIC_URL=http://localhost:4000
DATABASE_URL=postgres://restaurant:restaurant@localhost:15433/restaurant_dk
REDIS_URL=redis://localhost:16379
SMTP_URL=smtp://127.0.0.1:11025
S3_ENDPOINT=http://localhost:19000
MEDIA_PUBLIC_BASE_URL=http://localhost:19000/restaurant-dk-media
ADDRESS_PROVIDER=fake
SMS_PROVIDER=console
GOOGLE_SIGNIN_PROVIDER=none
DEV_SKIP_ADMIN_TOTP=false
DEV_SKIP_PHONE_OTP=false
```

Set these in the sibling frontend .env file before building:

```dotenv
NEXT_PUBLIC_API_URL=http://localhost:4000
NEXT_PUBLIC_SITE_URL=http://localhost:3000
E2E_API_URL=http://localhost:4000
E2E_BASE_URL=http://localhost:3000
```

For a production-mode local check, build the frontend while the API is ready,
then run `npm run start:local` instead of the dev server. Use one web server
at a time. In frontend PowerShell, set `$env:PW_CHANNEL='msedge'` and run
`npm run test:e2e`. This changes demo records. Use a fresh test volume for
repeatable runs. Backend integration tests create disposable Docker containers.

Mailpit is at http://localhost:18025. MinIO uses ports 19000 and 19001.
To stop infrastructure without deleting data, use
`docker compose -f docker-compose.yml -f compose.local.yml stop`.

## Live launch

Follow LAUNCH.md and run `npm run check:launch` against the private deployment
file. The local settings, demo credentials, console SMS and sandbox payments
are suitable only for local tests.

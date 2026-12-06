# Restaurant DK — Backend API

Express 5 (TypeScript, MVC) · PostgreSQL 17 + PostGIS · Drizzle ORM · Redis · BullMQ.
Plans and specifications live in [`../docs`](../docs/README.md). The feature plans are in [`../docs/backend/features`](../docs/backend/features/README.md).

## Requirements

- Node.js ≥ 24 (developed on 26)
- Docker (local Postgres/Redis/Mailpit and the integration tests)

## Getting started

```bash
cp .env.example .env
docker compose up -d --wait   # Postgres+PostGIS :5433, Redis :6379, Mailpit UI :8025, MinIO :9000/:9001
npm install
npm run db:migrate
npm run storage:setup         # creates the local upload bucket (once)
npm run dev                   # API on http://localhost:4000
npm run dev:worker            # outbox relay + background jobs (second terminal)
```

API docs (development): http://localhost:4000/api/v1/docs · Health: `/health/live`, `/health/ready`

## Trying the API by hand (Postman)

```bash
npm run db:seed:dev            # demo accounts, a live "Demo Pizzeria" with a menu, a draft "Demo Burger"
npm run db:seed:dev -- --reset # start over (also clears local auth rate limits)
npm run postman                # regenerates postman/restaurant-dk.postman_collection.json from the OpenAPI docs
```

Import `postman/restaurant-dk.postman_collection.json` in Postman (File → Import) and check its `baseUrl` variable (the port from `PORT` in `.env`). Run a request in **0 · Start here**; each merchant/admin folder also signs in first, so "Run folder" works.

- Every demo account (`owner@`, `manager@`, `cashier@`, `kitchen@`, `driver@`, `customer@`, `admin@demo.test`) has the password `Demo-Restaurant-2026`. The admin's TOTP code is computed by the collection.
- Sessions are cookies (Postman keeps them); the collection echoes the `rdk_csrf` cookie as `x-csrf-token` automatically. Created ids (category, item, group, …) are saved into collection variables for the next requests.
- Email links (verify email, password reset) arrive in Mailpit (http://localhost:8025); SMS codes are printed in the API log; uploads need MinIO and a form-data POST to the presigned URL.
- The demo data is for local use only: the script refuses `NODE_ENV=production`.

## Scripts

| Script                               | What it does                                                                                                                                             |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dev` / `dev:worker`                 | API / worker with reload                                                                                                                                 |
| `build` → `start` / `start:worker`   | Compile to `dist/` and run                                                                                                                               |
| `typecheck` · `lint` · `format`      | Quality checks                                                                                                                                           |
| `test:unit`                          | Fast tests, no Docker                                                                                                                                    |
| `test:integration`                   | Real PostGIS + Redis through Testcontainers (Docker required; the first run pulls images)                                                                |
| `db:generate`                        | Create a migration from `src/models` changes (commit it)                                                                                                 |
| `db:migrate` / `db:migrate:prod`     | Apply migrations (dev / compiled release step)                                                                                                           |
| `storage:setup`                      | Create/configure the local MinIO bucket (public `public/*`, lifecycle). Not for production buckets                                                       |
| `admin:create` / `admin:create:prod` | Create a platform admin: `npm run admin:create -- --email a@b.dk --role super`. Prints the TOTP setup URL (password from `ADMIN_PASSWORD`, or generated) |

> **Windows note:** run the tests with `npm test…`, not `npx vitest`. The wrapper in `scripts/vitest.mjs` fixes a Vitest problem when the shell reports a lower-case drive letter (`d:\`), which happens in Git Bash.

## Authentication (F02)

- Browser sessions use httpOnly cookies: `rdk_access` (15 min JWT), `rdk_refresh` (rotated on every use, path `/api/v1/auth`), `rdk_guest` (guest checkout, 7 days).
- **CSRF:** on unsafe requests that carry those cookies, send the readable `rdk_csrf` cookie value in the `x-csrf-token` header.
- Non-browser clients may send `Authorization: Bearer <access token>` instead.
- Admins always need TOTP. Emails (verification, reset) are sent by the worker; in development open Mailpit at http://localhost:8025. SMS codes are printed to the API log (`[dev SMS]`).

## Authorization (F03)

- Named permissions in `src/config/permissions.ts`; routes require permissions, never role names.
- Merchant endpoints are added as rows in `src/routes/merchant/merchant-route-table.ts` plus a handler with the same id. That automatically applies `tenantScope` (404 for other tenants) and `authorize(permission)`, and adds the route to the cross-tenant test matrix.
- Admin endpoints use `authorizeAdmin('admin.…')` (admin role + TOTP + permission).

## Audit log (F04)

- Inside the transaction of every audited change: `await recordAudit(tx, auditContextFromRequest(req), { action, entity, entityId, merchantId, restaurantId, before, after })`. Only changed fields are stored; secrets are redacted.
- `audit_logs` is append-only (DB triggers) and partitioned by month; the worker creates partitions and drops those older than 5 years.

## Merchant onboarding (F05)

- Local flow: `CVR_PROVIDER=fake` (any valid CVR is an active test company; `10000017` ceased, `10000025` not found, `99xxxxxx` register unavailable). Applications email `SALES_INBOX_EMAIL` (see Mailpit).
- New go-live requirements go into `GO_LIVE_CHECKS` in `src/services/restaurant-setup.service.ts`.

## Restaurant profile, hours & status (F06)

- Opening-hours logic is pure and table-tested in `src/services/hours.ts` (`computeStatus`, `serviceStatus`, `validateWeekly`); times are Copenhagen wall-clock, DST-aware.
- Public reads: `GET /api/v1/restaurants/:slug` (live/paused only, `Cache-Control: public, max-age=5`) and `GET /api/v1/cuisines`.
- `restaurant.updated/paused/resumed` events POST to `FRONTEND_REVALIDATE_URL` with the `x-revalidate-secret` header (`REVALIDATE_SECRET`); unset = skipped. The worker ends expired busy pauses every minute.

## Uploads (F07)

- Browser → presigned POST straight to S3-compatible storage (`POST …/uploads/presign`, then `…/complete`); the API never handles file bytes. The worker's `image-processing` queue (sharp) checks magic bytes, strips EXIF/GPS and writes `thumb`/`card`/`full` as WebP + AVIF (+ JPEG for `full`) under `public/media/{id}/`.
- Only `public/*` is readable (served via `MEDIA_PUBLIC_BASE_URL`, a CDN in production); originals stay private and are deleted after 7 days, unattached uploads after 24 h.
- Attach images in the owning transaction with `attachMedia()` / `detachMedia()` from `src/services/media.service.ts` (one image per entity; F08 uses `menu_item`).

## Menu (F08)

- Editor: `GET/POST/PATCH/PUT/DELETE /api/v1/merchant/restaurants/:rid/menu/…` (`menu.write`; availability via `menu.availability.write` for cashier/kitchen). Every change is audited, writes a `menu.changed` outbox event and bumps the Redis menu cache version (`bumpMenuVersion`).
- Public: `GET /api/v1/restaurants/:slug/menu` (`max-age=15`) shows only declared, available, orderable items. Time windows and sold-out marks are applied per request. `GET /api/v1/allergens` lists the 14 EU allergens.
- Composite FKs `(id, restaurant_id)` keep every menu link inside one restaurant at the database level.
- Import: `POST …/menu/import` (and `/api/v1/admin/restaurants/:id/menu/import`) accepts `text/csv` or JSON, `?dryRun=true` by default, `&mode=replace` to remove missing SKUs. It is idempotent by SKU, and any error changes nothing (row-numbered `IMPORT_INVALID`).
- An item is customer-visible only with an allergen declaration (`allergens_declared_at`); go-live needs at least one (`NO_MENU_ITEMS`).

## Addresses (F09)

- `ADDRESS_PROVIDER`: `dawa-compatible` (any service speaking the DAWA format at `ADDRESS_API_URL`, optional fallback URL with a circuit breaker), `fake` (sample data, dev/tests) or `none` (503). DAWA itself closed on 1 Oct 2026; the production provider is still to be chosen (see the F09 plan).
- Public lookups: `GET /api/v1/addresses/autocomplete?q=` (30/min per IP, cached 24 h), `/addresses/resolve/:providerId`, `/addresses/reverse?lat=&lng=` (≤ 100 m, Denmark only), `/postcodes/:code`. The request log never contains the query string of these routes.
- Saved addresses: `GET/POST/PATCH/DELETE /api/v1/me/addresses`. Only provider addresses (`providerId`) plus floor/door/instructions; max 10, one default.
- Postcodes: synced monthly by the worker, or `npm run postcodes:sync`.

## Delivery zones (F10)

- `GET/POST /api/v1/merchant/restaurants/:rid/delivery-zones`, `PATCH/DELETE …/:zoneId`, `POST …/:zoneId/activate|deactivate`, `POST …/test-point {lat,lng}`.
- Radius zones (300–15,000 m around the pin, stored as a 64-point circle) or GeoJSON polygons (`[lng, lat]`; invalid shapes refused with the reason; ≤ 1,500 km²; within 20 km of the restaurant; simplified to ≤ 500 vertices). Max 10 per restaurant; overlaps: the lowest `priority` wins.
- Who can do what: managers create, edit and delete zones (`zone.write`); cashiers can also switch them on and off (`zone.toggle`); all staff can read and test a point.
- A live restaurant without pickup always keeps one active zone. Going live needs an active zone or pickup (`NO_DELIVERY_ZONE_OR_PICKUP`). Moving the pin re-centres radius zones and flags polygons `needsReview`.
- Public quote: `GET /api/v1/restaurants/:slug/delivery?lat=&lng=` returns the fee, minimum order and extra minutes, or `OUT_OF_AREA`. The coordinates are never logged.
- For later features: `matchZone()` (cart and checkout) and `eligibleRestaurants()` (discovery) in `zone.service.ts`.

## Discovery & search (F11)

- `GET /api/v1/restaurants?lat=&lng=&mode=delivery|pickup` lists restaurants delivering to the point (an active zone covers it) or with pickup within 8 km. Only live restaurants of verified merchants; busy-paused ones are left out at once. Each card has the fee, minimum order, ETA range, distance, status and what the restaurant offers at that point. 20 per page with an opaque `cursor`.
- Filters: `cuisine=pizza,sushi`, `openNow`, `freeDelivery`, `maxMinOrder`, `q`. Sorts: `recommended` (open first, then ETA), `distance`, `eta`, `delivery_fee`. The ranking rules are public (P2B) and documented in the OpenAPI description.
- `GET /api/v1/search?lat=&lng=&q=` matches restaurant names, cuisines and orderable dishes (pg_trgm: "pizzaria" finds "Pizzeria"), with up to 3 dishes per restaurant.
- `GET /api/v1/restaurants/:slug?lat=&lng=` adds delivery/pickup `eligibility` for that address.
- Computed per request, not cached; 60 requests/min per IP; positions and search terms are never logged.

## Cart (F12)

- `GET /api/v1/cart`, `POST /cart/items`, `PATCH|DELETE /cart/items/:lineId`, `DELETE /cart/restaurants/:restaurantId`, `PUT /cart/restaurants/:restaurantId/prefs` (delivery/pickup, ASAP or a 15-minute slot, note), `GET /cart/restaurants/:restaurantId/slots`, `PUT /cart/address`, `POST /cart/merge`.
- The signed-in user's cart, or a guest's via the httpOnly `rdk_cart` cookie (only its hash is stored); guest writes need the CSRF header like any session. After sign-in, `POST /cart/merge` moves the guest cart over.
- Up to 3 restaurants (`app_settings` key `checkout.max_restaurants`), 50 lines, 99 per line. Identical configurations merge.
- Prices are computed on every read from the live menu by `pricing.service.ts` (shared with checkout). Each restaurant group has `issues[]` (closed, paused, out of zone, below minimum order, item unavailable, invalid options, slot, price changed) and `orderable`.
- Carts expire after 7 days without a change; the worker deletes them.

## Checkout (F13)

- `POST /api/v1/checkouts/quote` returns totals, VAT and issues for the chosen cart groups without writing anything. `POST /checkouts` places them: one checkout, one independent order per restaurant (number `{prefix}-{n}`, e.g. `DP-1001`), and one payment record each (`pay_on_delivery` or `pay_at_pickup`, `unpaid`). `GET /checkouts/:id` returns the receipt; `GET /me/orders` returns the history grouped by checkout.
- All or nothing: every group is re-priced from the live menu in one transaction. Any blocking issue answers 422 `CHECKOUT_INVALID` with the issues per restaurant, and nothing is placed. If `expectedTotalOre` differs from the server's total, the answer is 409 `PRICE_CHANGED`. The purchased groups leave the cart.
- `POST /checkouts` needs an `Idempotency-Key` header. A repeat with the same body returns the stored 201 (`Idempotent-Replayed: true`); a different body with the same key gets 422; a repeat while the first request runs gets 409. Failed attempts are not stored.
- Who can order: signed-in customers with a verified phone, or guests with a phone verified by SMS code (`rdk_guest` cookie), the cart cookie and a name. COD limits (D10): 2 unfinished unpaid checkouts per phone (`checkout.cod_max_open_checkouts`), and first-time customers at most 1,000 kr per order (`checkout.first_order_max_ore`). Blocked accounts and phones (`blocked_phones`) are refused. Rate limit: 10 attempts per 10 minutes.
- Orders store snapshots: item, variant and option names, prices, allergens, the restaurant's name and CVR, the contact and the address. `marketplace_commission_ore` is always 0, enforced by a database CHECK. VAT is included per rate, rounded half-up per line; delivery is VAT'd at 25 %.
- Events: `order.placed` (per order) and `checkout.placed` go through the outbox; F14 and F18 consume them.

## Order lifecycle & real-time (F14)

- Merchant: `GET /api/v1/merchant/restaurants/:restaurantId/orders?status=active|scheduled|completed`, `GET …/orders/:orderId` (with history), `POST …/orders/:orderId/accept` (`prepMinutes` 5–120), `POST …/reject` (reason), `POST …/status` (`preparing`, `ready`, `picked_up`, `cancelled_by_restaurant` with a reason). Every write sends the order's `version`; a stale one gets 409 `ORDER_STATE_CONFLICT` with the current state. `Idempotency-Key` is optional.
- Customer or guest: `POST /api/v1/orders/:orderId/cancel` until the restaurant accepts. Admin: `POST /api/v1/admin/orders/:orderId/cancel` (audited).
- Permissions: kitchen accepts and cooks; picking up needs `order.handover` (manager, cashier); cancelling an accepted order needs `order.cancel` (manager, owner).
- The worker sweeps every 15 s: scheduled orders appear at `scheduled_for − prep − 10 min`, unaccepted orders are escalated after 3 min (SMS to owner and managers) and expire after 8 min. Settings in `src/config/orders.ts`.
- Real-time: Socket.IO namespace `/rt`, path `/socket.io`, authenticated by the session cookie (or `auth.token`; guests by `rdk_guest`). `emit('join', { room: 'restaurant:{id}' | 'checkout:{id}' }, ack)`. Events: `order.placed`, `order.updated`, `order.escalated`, `restaurant.paused`, … each with `version`. Refetch over REST on every (re)connect.

## Staff (F15)

- Invites: `POST /api/v1/merchant/staff/invites` (`email` and/or `phone`, `roles[]`), `POST …/invites/:inviteId/resend`, `DELETE …/invites/:inviteId`. The worker sends the link by SMS and/or email; it works for 72 hours. Rate limit: 20 per merchant per hour.
- Accepting: `POST /api/v1/auth/staff/accept-invite` (`token`). An existing account must be signed in (409 `SIGN_IN_REQUIRED`). Otherwise a new account is created from `firstName`, `password` (and `email` for phone invites) and signed in.
- `GET /api/v1/merchant/restaurants/:restaurantId/staff`: members (including deactivated ones), pending invites and kitchen screens. `PATCH /merchant/staff/:membershipId/roles`, `POST …/deactivate`, `POST …/reactivate`.
- Managers invite and manage only cashiers, kitchen staff and drivers of their own restaurants. Only owners grant `manager`. Nobody deactivates themselves, and the last owner stays.
- Deactivation keeps the roles and revokes every session. The next request is refused, and the worker closes the person's sockets (room `user:{id}`).
- Kitchen screens: `POST /merchant/restaurants/:restaurantId/devices` (`name`) returns a one-time pairing code (8 characters, 10 minutes). The tablet calls `POST /api/v1/auth/device/pair` (`code`) and stays signed in, 90 days after its last use. `POST …/devices/:deviceId/pairing-code` issues a new code; `DELETE …/devices/:deviceId` removes the screen. Device accounts (`user.kind = device`) have no personal data and only the kitchen role.

## Delivery (F16)

- Driver app (`/api/v1/delivery`, drivers only):
  - shifts: `POST /shifts/start` (`restaurantId`), `GET /shifts/current`, `POST /shifts/:shiftId/end` (409 `ACTIVE_TASKS` while holding deliveries);
  - tasks: `GET /tasks?status=active|history` and `GET /tasks/:taskId`;
  - steps: `POST /tasks/:taskId/accept | picked-up | out-for-delivery | complete | fail`. Each step accepts an optional `version` and `Idempotency-Key`.
- `complete` needs `{method: cash | terminal | prepaid, collectedAmountOre, terminalRef?}`. It marks the payment paid, logs a `payment_transactions` row and flags any difference.
- Merchant:
  - `GET /merchant/restaurants/:restaurantId/drivers?onShift=true`;
  - `POST …/orders/:orderId/assign` (`driverUserId`), `POST …/unassign`. These need `delivery.manage` and work on delivery orders that are accepted, preparing or ready; a driver who is not on shift gets a warning.
  - After a failed delivery: `POST …/delivery-retry` (back to ready) or `POST …/delivery-close` (payment uncollected, no-show counted), both with `delivery.resolve`.
- Drivers see only their own tasks. The phone is masked once a task is finished, and after 24 h only the street remains. Deactivating a driver, or removing their role, unassigns their tasks and returns food that is on the road to `ready`.
- Real-time: `delivery.assigned | updated | unassigned | failed` reach the driver's `user:{id}` room and `restaurant:{id}`.

## Payments (F17)

- Collections: the driver's `complete` (F16) or the counter's `POST /merchant/restaurants/:restaurantId/orders/:orderId/mark-paid`. Send one method (`cash | terminal`, amount, `terminalRef?`) or a split `collections[]`.
  - The payment becomes paid with at most the amount due. Tips are kept as the difference; short payments get `needsReview`.
  - Pickup orders: cashier and up. Delivery orders: manager corrections only, and only while no driver holds them.
- Offline refunds: `POST …/orders/:orderId/refunds` (`amountOre`, `reason`, `payment.manage`). This is a record only, up to the amount paid.
- Driver cash (`cash.reconcile`):
  - `GET …/shifts?date=&status=all|open|to_reconcile|reconciled` and `GET …/shifts/:shiftId` (every collection);
  - `POST …/shifts/:shiftId/reconcile` (`handedInCashOre`) locks the shift. Owners correct it later with `POST …/adjustments`.
  - The worker ends shifts open longer than 14 h.
- `GET …/payments/summary?from&to` (`report.read`): paid, unpaid, uncollected, refunded, cash vs terminal, tips. Commission is always 0.
- `GET …/payments/export?from&to&lang=da|en` (`report.read`): a CSV with one row per order for the accountant (Danish Excel format).
- Restaurant guide (Danish): `../docs/guides/kasseafstemning-restauranter.md`.
- No customer or unauthenticated request can mark a payment paid.

## Structure (MVC)

```
src/
  server.ts / worker.ts   entry points (API process, worker process)
  app.ts                  express app factory (middlewares → routes → error handler)
  config/                 env (zod-validated), db, redis, logger
  routes/                 URL → controller mapping (/health, /api/v1/*)
  controllers/            thin HTTP layer
  services/               business logic and transactions
  models/                 Drizzle table schemas (the M in MVC)
  views/                  response presenters (from F02 onward)
  middlewares/            requestId, validate, rateLimit, errorHandler, httpLogger
  jobs/                   BullMQ queues and job handlers (outbox relay)
  docs/                   OpenAPI registry, per-feature path docs
  utils/                  errors, money (øre), time (Europe/Copenhagen), shutdown
drizzle/                  SQL migrations (generated, reviewed, committed)
tests/unit · tests/integration
```

## Conventions

- Money is **integer øre**. Timestamps are stored in UTC and business time is computed in **Europe/Copenhagen**.
- Errors use RFC 9457 problem details with a stable `code` (`application/problem+json`).
- Controllers are thin; services own DB transactions; domain events go through the **outbox** in the same transaction (`enqueueEvent(tx, …)`).
- Every endpoint gets a Zod schema and an OpenAPI registration in `src/docs/paths`.
- No PII in logs.

## Deployment

One Docker image, three commands: `node dist/server.js` (API), `node dist/worker.js` (worker), `node dist/db/migrate.cli.js` (release step, run before the new version starts).

## Feature status

| Feature                                     | Status  |
| ------------------------------------------- | ------- |
| F01 Foundation                              | ✅ done |
| F02 Authentication                          | ✅ done |
| F03 Authorization (RBAC) & tenant isolation | ✅ done |
| F04 Audit log                               | ✅ done |
| F05 Merchant onboarding                     | ✅ done |
| F06 Restaurant profile, hours & status      | ✅ done |
| F07 Uploads (logo, cover, images)           | ✅ done |
| F08 Menu management                         | ✅ done |
| F09 Addresses & geocoding                   | ✅ done |
| F10 Delivery zones                          | ✅ done |
| F11 Discovery                               | ✅ done |
| F12 Cart                                    | ✅ done |
| F13 Checkout                                | ✅ done |
| F14 Order lifecycle & real-time             | ✅ done |
| F15 Staff management                        | ✅ done |
| F16 Delivery operations                     | ✅ done |
| F17 Payments (cash on delivery)             | ✅ done |
| F18 Notifications                           | next    |

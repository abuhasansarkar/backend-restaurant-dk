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
npm run db:seed:food           # 17 live demo restaurants (Copenhagen, Aarhus, Odense) with menus and dish photos from ../food-images
npm run db:seed:food -- --always-open   # open all day (testing at night); --normal-hours = 10–23 again
npm run db:seed:ecosystem      # after db:seed:food: staff logins per restaurant, combos, coupons, two weeks of orders and reviews, orders in progress
npm run db:seed:ecosystem -- --live     # add a fresh set of orders in progress
npm run postman                # regenerates ../restaurant-dk.postman_collection.json from the OpenAPI docs
```

Import `restaurant-dk.postman_collection.json` (in the folder above `backend/`) in Postman (File → Import) and check its `baseUrl` variable (the port from `PORT` in `.env`). It is the only file: variables, demo logins, tests and saved example responses are inside. Run a sign-in in **0 · Start here**, then any request; its docs list which earlier requests it needs. Each folder also signs in first, so "Run folder" works.

- Every demo account (`owner@`, `manager@`, `cashier@`, `kitchen@`, `driver@`, `customer@`, `admin@demo.test`) has the password `Demo-Restaurant-2026`. The admin's TOTP code is computed by the collection.
- Sessions are cookies (Postman keeps them); the collection echoes the `rdk_csrf` cookie as `x-csrf-token` automatically. Created ids (category, item, group, …) are saved into collection variables for the next requests.
- Email links (verify email, password reset) arrive in Mailpit (http://localhost:8025); SMS codes are printed in the API log; uploads need MinIO and a form-data POST to the presigned URL.
- The demo data is for local use only: the script refuses `NODE_ENV=production`.

#### Demo restaurants in several cities (`db:seed:food`)

Each city owner runs their own merchant (verified, with a verified POS terminal); every account has the password `Demo-Restaurant-2026`. Restaurant addresses are real register addresses, so address search, delivery zones (3 km: 29 kr, min. 100 kr; 7 km: 49 kr, min. 200 kr) and discovery line up.

| Owner account                    | Business                   | Restaurants                                                                              |
| -------------------------------- | -------------------------- | ---------------------------------------------------------------------------------------- |
| `owner@demo.test`                | Demo Restaurant ApS        | the 10 Copenhagen catalogue restaurants (`demo-*`)                                       |
| `owner.aarhus@demo.test`         | Aarhus Madhus ApS          | Aarhus Pizza Bar (Søndergade 2), Frederiksbjerg Curry (Jægergårdsgade 50), 8000 Aarhus C |
| `owner.latiner@demo.test`        | Latinerkvarterets Café ApS | Latinerkvarterets Café (Mejlgade 20, 8000 Aarhus C)                                      |
| `owner.odense@demo.test`         | Odense Food ApS            | Odense Kebab & Grill (Vestergade 30), Odense Sushi (Kongensgade 20), 5000 Odense C       |
| `owner.christianshavn@demo.test` | Christianshavn Wok ApS     | Christianshavn Thai (Torvegade 45, 1400 København K)                                     |
| `owner.istedgade@demo.test`      | Istedgade Burger ApS       | Istedgade Burger (Istedgade 60, 1650 København V)                                        |

Test customers: `customer@demo.test` (Vesterbrogade 10, 1620 København V), `kunde.aarhus@demo.test` (Klostergade 20, 8000 Aarhus C), `kunde.odense@demo.test` (Overgade 10, 5000 Odense C), each with a verified phone and a saved home address.

Addresses to type in the address search (with a real `ADDRESS_PROVIDER`):

- Copenhagen: Blågårdsgade 5, 2200 · Sankt Hans Gade 10, 2200 · Vesterbrogade 100, 1620 · Gammel Kongevej 100, 1850 · Amagerbrogade 50, 2300 · Strandboulevarden 20, 2100
- Aarhus: Klostergade 20, 8000 · Frederiks Allé 30, 8000 · Nørre Allé 20, 8000 · Mejlgade 35, 8000
- Odense: Overgade 10, 5000 · Nørregade 30, 5000 · Kongensgade 50, 5000
- Outer zone only (higher fee): Roskildevej 300, 2610 Rødovre
- Outside every zone (empty list): Algade 10, 4000 Roskilde · Torvet 1, 4600 Køge · Vestergade 5, 8600 Silkeborg

`db:seed:dev -- --reset` also removes the city owners, their restaurants and the test customers.

#### The whole flow with demo orders (`db:seed:ecosystem`)

Every live demo restaurant gets its own logins, `<role>.<restaurant>@demo.test` with the roles `manager`, `cashier`, `kitchen` and `driver`. The restaurant part is its slug without `demo-`, e.g. `kitchen.sushi@demo.test` or `driver.aarhus-pizza-bar@demo.test`. They see only that restaurant.

Each restaurant also gets a meal deal, the coupon `VELKOMMEN10` (10 %, from 100 kr.), two weeks of orders with deliveries, payments and reviews, and one order at every open step: accepted, cooking, ready at the counter, ready with the driver, on the way, and scheduled for tomorrow. New orders expire after 8 minutes when nobody accepts them, so place those yourself.

Order as `customer@demo.test` (Copenhagen), `kunde.aarhus@demo.test` or `kunde.odense@demo.test`. The customers behind the demo orders (`emma@`, `noah@`, …) have orders in progress and soon reach the limit for unpaid orders.

### Automated API tests (Postman / Newman)

`npm run postman` writes one file, `../restaurant-dk.postman_collection.json`:

- **Folders 0–8**: every endpoint, in flow order. Each request checks its exact status (planned error steps check their status and error code), and JSON responses are validated against the schema in the API docs. They create and change data: local or staging only.
- **Folder 9 · Safe for production**: read-only. Health, public pages, security headers, anonymous callers refused, unsigned webhooks refused, CORS, unknown routes, docs hidden.

Every response is also checked for: a response time under `maxResponseMs`, an `x-request-id` header, `x-content-type-options: nosniff`, and errors sent as `application/problem+json` with a `code`.

A full run sends about 400 requests, so wait 250 ms between them (300 per minute are allowed), and leave 15 minutes between two full runs (30 sign-ins per 15 minutes). For the two signed webhooks, start the API with the sandbox secrets of `.env.example`, or pass yours with `--env-var`:

```bash
npx newman run ../restaurant-dk.postman_collection.json --delay-request 250
npx newman run ../restaurant-dk.postman_collection.json --folder "9 · Safe for production (read-only checks)" \
  --env-var baseUrl=https://api.example.dk --env-var slug=<a live restaurant> --env-var docsEnabled=false
```

A run leaves a few things behind: demo orders, a draft "Demo Sushi", a pending terminal, the approved demo application (`customer@demo.test` then also owns that company), and Demo Pizzeria with new texts and open around the clock. `npm run db:seed:dev -- --reset` starts over.

Planned error steps (an invalid emailed token, a wrong SMS code, …) are listed in `src/scripts/postman-tests.ts`; every other request must succeed.

To refresh the saved example responses, run the collection on a database with only demo data and pass the report. Tokens and email addresses outside `demo.test` are masked, but look through the file before sharing it:

```bash
npx newman run ../restaurant-dk.postman_collection.json --reporters json --reporter-json-export run.json
npm run postman -- --examples run.json
```

## Scripts

| Script                               | What it does                                                                                                                                                                      |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dev` / `dev:worker`                 | API / worker with reload                                                                                                                                                          |
| `build` → `start` / `start:worker`   | Compile to `dist/` and run                                                                                                                                                        |
| `typecheck` · `lint` · `format`      | Quality checks                                                                                                                                                                    |
| `test:unit`                          | Fast tests, no Docker                                                                                                                                                             |
| `test:integration`                   | Real PostGIS + Redis through Testcontainers (Docker required; the first run pulls images)                                                                                         |
| `db:generate`                        | Create a migration from `src/models` changes (commit it)                                                                                                                          |
| `db:migrate` / `db:migrate:prod`     | Apply migrations (dev / compiled release step)                                                                                                                                    |
| `storage:setup`                      | Create/configure the local MinIO bucket (public `public/*`, lifecycle). Not for production buckets                                                                                |
| `admin:create` / `admin:create:prod` | Create a platform admin: `npm run admin:create -- --email a@b.dk --role super`. Prints a QR code to scan with an authenticator app (password from `ADMIN_PASSWORD`, or generated) |

> **Windows note:** run the tests with `npm test…`, not `npx vitest`. The wrapper in `scripts/vitest.mjs` fixes a Vitest problem when the shell reports a lower-case drive letter (`d:\`), which happens in Git Bash.

## Authentication (F02)

- Browser sessions use httpOnly cookies: `rdk_access` (15 min JWT), `rdk_refresh` (rotated on every use, path `/api/v1/auth`), `rdk_guest` (guest checkout, 7 days).
- **CSRF:** on unsafe requests that carry those cookies, send the readable `rdk_csrf` cookie value in the `x-csrf-token` header.
- Non-browser clients may send `Authorization: Bearer <access token>` instead.
- Admins always need TOTP. Emails (verification, reset) are sent by the worker; in development open Mailpit at http://localhost:8025. SMS codes are printed to the API log (`[dev SMS]`).
- **Email verification:** the email has a link (24 h) and a 6-digit code (30 min). Verify with `POST /auth/verify-email` `{token}` or `POST /auth/verify-email/code` `{email, code}`; `POST /auth/verify-email/resend` `{email}` sends a new one (always 202, rate-limited per address).
- **Sign in with Google (customers):** set `GOOGLE_SIGNIN_PROVIDER=google` with `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET` (OAuth client "Web application" in Google Cloud; redirect URI `<API_PUBLIC_URL>/api/v1/auth/google/callback`). `GOOGLE_SIGNIN_PROVIDER=fake` tries the flow locally without Google (signs in as `google.kunde@demo.test`). Off by default. Admin, staff and device accounts are refused. Details: F02 §13.

## Authorization (F03)

- Named permissions in `src/config/permissions.ts`; routes require permissions, never role names.
- Merchant endpoints are added as rows in `src/routes/merchant/merchant-route-table.ts` plus a handler with the same id. That automatically applies `tenantScope` (404 for other tenants) and `authorize(permission)`, and adds the route to the cross-tenant test matrix.
- Admin endpoints use `authorizeAdmin('admin.…')` (admin role + TOTP + permission).

## Audit log (F04)

- Inside the transaction of every audited change: `await recordAudit(tx, auditContextFromRequest(req), { action, entity, entityId, merchantId, restaurantId, before, after })`. Only changed fields are stored; secrets are redacted.
- `audit_logs` is append-only (DB triggers) and partitioned by month; the worker creates partitions and drops those older than 5 years.

## Merchant onboarding (F05)

- Applicants choose: company details from the CVR register, or typed by themselves (`manual: true` with `legalName` and `address`). A valid CVR number is needed either way. Typed details stay `cvrVerified: false` until an admin confirms them; the checklist keeps what the register said (`register.result`, `register.name`). A ceased company is refused both ways.
- When the register does not answer, the API logs `CVR register unavailable` with the reason (`HTTP 401` = wrong or revoked login) and applicants type their details.
- Local flow: `CVR_PROVIDER=fake` (any valid CVR is an active test company; `10000017` ceased, `10000025` not found, `99xxxxxx` register unavailable). Applications email `SALES_INBOX_EMAIL` (see Mailpit).
- New go-live requirements go into `GO_LIVE_CHECKS` in `src/services/restaurant-setup.service.ts`.
- CVR lookups: `CVR_PROVIDER=virk` uses the official register (Erhvervsstyrelsen, `CVR_API_USER`/`CVR_API_PASSWORD`, plain HTTP only); `cvrapi` uses cvrapi.dk; `manual` leaves checks to admins; `fake` is for development, the demo seed and Postman.

## Restaurant profile, hours & status (F06)

- Opening-hours logic is pure and table-tested in `src/services/hours.ts` (`computeStatus`, `serviceStatus`, `validateWeekly`); times are Copenhagen wall-clock, DST-aware.
- Public reads: `GET /api/v1/restaurants/:slug` (live/paused only, `Cache-Control: public, max-age=5`) and `GET /api/v1/cuisines`.
- `restaurant.updated/paused/resumed` events POST to `FRONTEND_REVALIDATE_URL` with the `x-revalidate-secret` header (`REVALIDATE_SECRET`); unset = skipped. The worker ends expired busy pauses every minute.

## Uploads (F07)

- Browser or app → signed PUT straight to the storage (`POST …/uploads/presign`, send the file as told in `upload`, then `…/complete`, which refuses more than 10 MB); the API never handles file bytes. Production uses Cloudflare R2, development MinIO; any S3-compatible store works. The worker's `image-processing` queue (sharp) checks magic bytes, strips EXIF/GPS and writes `thumb`/`card`/`full` as WebP + AVIF (+ JPEG for `full`) next to the original.
- Every restaurant has its own folder, named after it: `public/restaurants/{slug}-{end of its id}/{logo,cover,menu,combos}/{image}/card.webp`, the same under `originals/`, and complaint photos under `private/…/complaints/{order}/`. The name is fixed at the first upload (`restaurants.media_folder`), so a rename does not split it. Images of the platform are under `public/platform/{banners,cuisines,app}/`.
- Only `public/*` is readable (served via `MEDIA_PUBLIC_BASE_URL`, a CDN in production; R2 opens a bucket as a whole, so there it has a bucket of its own, `S3_PUBLIC_BUCKET`); originals stay private and are deleted after 7 days, unattached uploads after 24 h.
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
- Production address data: DanskAdresseAPI in DAWA format (`ADDRESS_PROVIDER=dawa-compatible`, `ADDRESS_API_URL=https://api.danskadresseapi.dk/dawa`, `ADDRESS_API_KEY`). Keep `fake` for development, the demo seed and Postman.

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

## Menu filters, price & rating (F26)

- `GET /api/v1/restaurants/:slug/menu` takes optional filters, combined with AND:
  - `q`: text in the name or description, Danish or English, any case (æ/ø/å included);
  - `dietary=vegetarian,vegan`: every listed label must apply;
  - `excludeAllergens=gluten,milk`: drops items that contain **or may contain** them;
  - `minPriceOre` / `maxPriceOre`.
- Filters only narrow the public menu. Hidden items (undeclared, unavailable, sold out, outside their time window) never appear. Empty categories are dropped, and matching items get `fromPriceOre` (the cheapest variant, or the base price; modifiers never count). Allergen and dietary filters add a `notice`: the data is the restaurant's own declaration, not a medical guarantee. Without filters the response is exactly as before. Unknown parameters → 400.
- Filtering runs in memory on the cached menu, so no cache entry ever depends on a filter.
- `GET /api/v1/search` adds `minPriceOre` / `maxPriceOre` and `sort=relevance|price_asc|price_desc`. Dishes carry `fromPriceOre`. With a price range, a restaurant needs a matching dish in it.
- `GET /api/v1/restaurants` adds `minRating=1..5` (only shown ratings: ≥ 5 reviews in 12 months) and `sort=rating` (average, then review count, then ETA and distance; open restaurants still come first).

## Coupons (F27)

- Merchant (owner and manager, permission `coupon.manage`): `GET|POST /api/v1/merchant/restaurants/:restaurantId/coupons`, `GET|PATCH|DELETE …/coupons/:couponId`, `POST …/coupons/:couponId/activate|deactivate`. A coupon is `fixed` (`amountOre`) or `percent` (`percent`, optional `maxDiscountOre`), with optional `minSubtotalOre`, `validFrom`/`validUntil`, `usageLimit`, `perCustomerLimit`, `firstOrderOnly` and `fulfilment` (`any`, `delivery` or `pickup`). Codes are upper-cased, 3–32 of `A–Z 0–9 -`, and unique per restaurant (409 `COUPON_CODE_TAKEN`); at most 200 per restaurant. `PATCH` needs `version` (409 `VERSION_CONFLICT`). The code and kind are locked once the coupon has been used (409 `COUPON_LOCKED`). Delete is soft, so placed orders keep their coupon and the code can be reused. Every change is audited and emits `coupon.changed`.
- Checkout: each group may carry `couponCode`, and it applies only to that restaurant. The discount comes off the food subtotal (items and options, never the delivery fee): fixed, or percent rounded half-up to whole øre, capped by `maxDiscountOre` and the subtotal. The quote shows `discountOre`, the net `totalOre`, and `coupon` or `couponError` per group. Placing with a refused code fails the whole checkout (all or nothing): 404 `COUPON_NOT_FOUND` (also for another restaurant's code), or 422 `COUPON_INACTIVE`, `COUPON_EXPIRED`, `COUPON_NOT_STARTED`, `COUPON_MIN_ORDER_NOT_MET`, `COUPON_FULFILMENT_NOT_ALLOWED`, `COUPON_USAGE_LIMIT_REACHED`, `COUPON_CUSTOMER_LIMIT_REACHED` or `COUPON_NOT_ELIGIBLE` (first order only).
- The coupon row is locked while an order is placed, so limits hold under concurrency (tested: 20 parallel checkouts on a limit of 5 place exactly 5). Per-customer limits count by a hash of the verified phone, the same for customers and guests.
- The order stores `discount_ore`, a `coupon_snapshot` (later edits never change it) and the net total. The payment's `amountDueOre`, and the online charge, are the discounted total. VAT: the discount is split across the order's VAT rates by largest remainder (D18), shown as negative lines merged into `vatBreakdown`.
- The restaurant funds the discount (D16): commission stays 0. Reports, statements and CSV exports already show `discountsOre`.
- A use is given back (`coupon_redemptions.released_at`, `used_count − 1`) when the order ends unfulfilled: rejected, expired, cancelled (by customer, restaurant or admin) or unpaid online (`payment_expired`). Completed and refunded orders keep their use.

## Combos / meal deals (F28)

- Merchant (`menu.read` to read; `menu.write`, i.e. owner and manager, to change):
  - `GET|POST /api/v1/merchant/restaurants/:restaurantId/menu/combos`;
  - `GET|PATCH|DELETE …/menu/combos/:comboId`;
  - `POST …/menu/combos/:comboId/availability`.
- A combo has a price, an optional menu category, and 1–6 slots. Each slot has `minSelect`…`maxSelect` (1–5), `allowRepeat`, and 1–50 choices. A choice is an item of the same restaurant, optionally one variant, with a `supplementOre`.
- `PATCH` needs `version`. `slots` in a `PATCH` replaces the whole slot set, with new ids. References are checked inside the restaurant, and an item, category or variant from elsewhere gets 400 `COMBO_INVALID`. Delete is soft. Changes are audited (`combo.*`), emit `menu.changed` and refresh the public menu cache.
- Price = combo price + each picked part's supplement × quantity. Parts carry no options in v1: an item's option groups are not asked inside a combo.
- Public menu: `GET /restaurants/:slug/menu` adds `combos[]` when the restaurant has combos to show. Each combo includes:
  - `fromPriceOre`;
  - `allergens`, the union over every part that can be chosen, plus `allergensDependOnChoices`;
  - `dietaryFlags`, the labels shared by all parts.

  Sold-out or out-of-window parts drop out, and a slot that can no longer be filled hides the combo. A part without an allergen declaration hides the combo entirely. F26 filters apply: a combo passes only if every possible part passes, and the price range uses `fromPriceOre`.

- Cart: `POST /cart/items` takes `{comboId, choices:[{slotId, choiceId, qty}]}`. Wrong picks get 400 `COMBO_CHOICE_INVALID`, and an unknown or deleted combo gets 404 `COMBO_NOT_FOUND`. The same parts in any order make the same line. Cart and quote re-check every part:
  - a slot rule fails with `MODIFIER_INVALID` (`SLOT_MIN`, `SLOT_MAX`, `CHOICE_REMOVED`, `REPEAT_NOT_ALLOWED`);
  - an unorderable part fails with `ITEM_UNAVAILABLE` (e.g. `SOLD_OUT`);
  - `groupId` is the slot.
- Order:
  - A combo is one order line (`itemId: null`, `comboId`, `combo`) with a snapshot of the parts, the price and the VAT split. Later menu edits never change it.
  - The line's allergens are the union over the chosen parts.
  - The kitchen ticket lists the parts per slot (`components`).
  - Reorder puts the same combo and parts back.
  - The top-items report groups combos by combo id (`kind: 'combo'`).
  - Coupons count the combo price.
- VAT: a combo line's total is split across its parts' VAT rates in proportion to their own prices, by largest remainder (D18, ⚖️). The order's `vatBreakdown` shows the split.

## DAC7 yearly export (F29)

- `GET /api/v1/admin/exports/dac7?year=YYYY` (super only, permission `admin.export.dac7`) streams the DAC7 working file for a calendar year (Copenhagen time).
  - Format: CSV with BOM, `;` separator, decimal comma.
  - One row per seller (merchant) with a completed order or a refund in the year:
    - identity: legal name, CVR, address, bank details decrypted, restaurants;
    - gross, refunds, net, activities and fees (always 0), for the year and Q1–Q4;
    - the split by `cod_cash`, `cod_terminal` and `online`;
    - `missingFields`.
- **Step-up:** the request needs a fresh authenticator code in `x-totp-code`, accepted once. The code used to sign in does not work again.
  - No code → 401 `TOTP_REQUIRED`; a wrong or reused code → 401 `TOTP_INVALID`.
- **Year rule:** the current year → 422 `DAC7_PERIOD_INCOMPLETE`, unless `override=true&reason=…` (10+ characters, audited). A future year is always refused.
- **Settings:** the open legal choices ⚖️ are the app settings `dac7.consideration_basis`, `dac7.period_date` and `dac7.exclusions`. They are printed in the file's header block.
- **Audit:** every download is audited (`dac7.exported`: year, seller count, override), without CVRs, bank numbers or amounts. ⚠️ The file holds bank details: never e-mail it.

## Production hardening (F30)

- **Outbox:**
  - Events are claimed for 30 s, published outside the transaction with a 5 s timeout, then marked.
  - Order is kept per aggregate, so one stuck event no longer blocks the others.
  - A failure waits `2^attempts s` (at most 15 min, ± 20 %). After 10 failures the event is `dead`, its aggregate waits, and an `outbox_dead` alert is logged.
  - Super admins list events and replay dead ones (permission `admin.outbox.replay`):
    - `GET /api/v1/admin/outbox?status=dead|pending|published`;
    - `POST /api/v1/admin/outbox/:id/replay {reason}`, audited.
  - `GET /admin/metrics/live` shows `outbox.oldestPendingAgeS`, `deadCount` and `publishFailures1m`.
  - The worker logs these every minute, with alerts at > 60 s pending or any dead event.
- **Idempotency:**
  - The business transaction stamps the idempotency record through its outbox write.
  - After a crash between the commit and storing the response, the retry rebuilds the answer from the data (`Idempotent-Replayed: true`) instead of answering 409 until the key expires or running the work twice. This covers checkout, order actions, mark-paid and refunds, and delivery steps.
  - Unfinished records that never committed are taken over after 60 s.
- **Audit and logs:**
  - The terminal manual match and its audit entry commit together.
  - Request logs drop the query string on `/api/v1/admin/*`, and blank `q, email, phone, name, token, code` elsewhere.
  - Rows that land in `audit_logs_default` are moved to monthly partitions by the hourly maintenance, with an `audit_default_rows` alert if any remain.
- **Database roles:** `scripts/db-roles.sql` (run by ops, safe to run again) creates three roles:
  - `rdk_migrator` (owner, migrations);
  - `rdk_app` (API: data, and only `INSERT/SELECT` on `audit_logs`);
  - `rdk_maintenance` (worker: the app's rights plus the `SECURITY DEFINER` partition functions).

  Give them passwords from the secret store and point each process's `DATABASE_URL` at its role.

- **Providers:** real SMS, POS vendor, PSP, email, geocoding and CVR providers still wait for the product owner's decisions (F30 §D).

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
- The worker sweeps every 15 s: scheduled orders appear at `scheduled_for − prep − 10 min`, unaccepted orders are escalated after 3 min (SMS to owner and managers, sent by F18) and expire after 8 min. Settings in `src/config/orders.ts`.
- Real-time: Socket.IO namespace `/rt`, path `/socket.io`, authenticated by the session cookie (or `auth.token`; guests by `rdk_guest`). `emit('join', { room: 'restaurant:{id}' | 'checkout:{id}' }, ack)`. Events: `order.placed`, `order.updated`, `order.escalated`, `restaurant.paused`, … each with `version`. Refetch over REST on every (re)connect.

## Staff (F15)

- Invites: `POST /api/v1/merchant/staff/invites` (`email` and/or `phone`, `roles[]`), `POST …/invites/:inviteId/resend`, `DELETE …/invites/:inviteId`. The worker sends the link by SMS and/or email; it works for 72 hours. Rate limit: 20 per merchant per hour.
- Accepting: `POST /api/v1/auth/staff/accept-invite` (`token`). An existing account must be signed in (409 `SIGN_IN_REQUIRED`). Otherwise a new account is created from `firstName`, `password` (and `email` for phone invites) and signed in.
- `GET /api/v1/merchant/restaurants/:restaurantId/staff`: members (including deactivated ones), pending invites and kitchen screens. `PATCH /merchant/staff/:membershipId/roles`, `POST …/deactivate`, `POST …/reactivate`.
- Managers invite and manage only cashiers, kitchen staff and drivers of their own restaurants. Only owners grant `manager`. Nobody deactivates themselves, and the last owner stays.
- Deactivation keeps the roles and revokes every session. The next request is refused, and the worker closes the person's sockets (room `user:{id}`).
- Kitchen screens: `POST /merchant/restaurants/:restaurantId/devices` (`name`) returns a one-time pairing code (8 characters, 10 minutes). The tablet calls `POST /api/v1/auth/device/pair` (`code`) and stays signed in, 90 days after its last use. `POST …/devices/:deviceId/pairing-code` issues a new code; `DELETE …/devices/:deviceId` removes the screen. Device accounts (`user.kind = device`) have no personal data and only the kitchen role. Since F19 they use only the kitchen display routes.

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

## Notifications (F18)

- Every customer, staff and driver message comes from one handler (`src/jobs/handlers/notification-events.handler.ts`). It routes domain events to templates and channels:

  | Event                                                 | Who                              | Channels                                    |
  | ----------------------------------------------------- | -------------------------------- | ------------------------------------------- |
  | `checkout.placed`                                     | customer                         | email + in-app                              |
  | `order.placed` (ASAP) / `order.released` (scheduled)  | owner, manager, cashier, kitchen | push                                        |
  | `order.escalated`                                     | owner, managers (verified phone) | SMS                                         |
  | accepted                                              | customer                         | push + in-app, SMS if no browser subscribed |
  | rejected / expired / cancelled by restaurant or admin | customer                         | SMS + email + in-app                        |
  | ready (pickup) · out for delivery                     | customer                         | SMS + push + in-app                         |
  | `delivery.assigned`                                   | driver                           | push + in-app                               |
  | `delivery.failed`                                     | customer · managers              | SMS · push                                  |
  | `payment.paid`                                        | customer                         | email receipt + in-app                      |
  | `refund.recorded`                                     | customer                         | email + in-app                              |

- Each message is stored once in `notifications` (unique `event_key, channel, recipient`) and then sent by the `notifications` queue (5 attempts, backoff, SMS first). A retried event or job never sends twice.
- Language: the user's `locale`; guests use the checkout's `locale` (`POST /checkouts` accepts `locale: da | en`). Email is sent only to verified addresses and carries the legal footer (`EMAIL_LEGAL_FOOTER`).
- Templates live in `src/views/notifications/templates.ts` (Danish and English; SMS within 160 GSM characters). Admins override them with `GET|PUT|DELETE /api/v1/admin/notification-templates/:key/:channel/:locale`, plus `/preview` and `/test` (`admin.settings.write`, audited). Only declared `{{variables}}` are accepted.
- Web push: `GET /api/v1/push/public-key` (null = off; set `VAPID_*`). `POST /api/v1/me/push-subscriptions` and `DELETE …/:id` work for signed-in users and for guests (who are stored by phone hash). Dead subscriptions (404/410) are deleted.
- In-app: `GET /api/v1/me/notifications?cursor=` (with `unread`) and `POST /api/v1/me/notifications/read` (`{ids}` or `{all: true}`). Live as socket event `notification.created` in `user:{id}`.
- The worker logs an error when more than 5 % of the last hour's messages failed (at least 20).

## Kitchen display (F19)

- `GET /api/v1/merchant/restaurants/:restaurantId/kitchen/queue` (`order.read`) returns `{serverTime, tickets}`. The queue holds released orders that are placed, accepted or preparing, ready orders for 10 minutes, and orders cancelled after acceptance until acknowledged (shown first). Then it is sorted by `dueAt`; screens turn amber at `warnAt` (80 % of prep time) and red after `dueAt`.
- `GET …/kitchen/orders/:orderId/ticket` is the print payload (reprints of any order). Tickets have lines with variants, modifiers, notes, allergens and `doneAt`, and **no customer contact data or prices**.
- `POST …/kitchen/orders/:orderId/accept` (`prepMinutes`) and `POST …/status` (`preparing | ready`) follow the F14 rules and answer with the ticket. `POST|DELETE …/items/:itemId/done` ticks lines. `POST …/acknowledge` clears a cancelled ticket on every screen.
- Socket room `kitchen:{restaurantId}`: `order.placed`, `order.accepted` (`autoPrint`), `order.updated`, `order.cancelled` (`ackRequired`), `kitchen.item_done | item_undone | acknowledged`. Refetch the queue on every (re)connect.
- Kitchen screen logins (devices) may use only the kitchen routes, the menu (read, sold out) and their restaurant: other routes answer 403 `DEVICE_NOT_ALLOWED`, and devices join only the kitchen room.

## Reports (F20)

- `GET /api/v1/merchant/restaurants/:restaurantId/reports/summary|items|fulfilment|cancellations|drivers?from&to` (`report.read`: manager, owner). Business days run 04:00–04:00 Copenhagen time; the default is the last 7 days, at most 366. Sales count completed orders (gross incl. VAT); refunds count on the day they were recorded; commission and processing fees are 0. `summary` has `groupBy=day|week|month` with every bucket filled.
- `GET …/reports/orders.csv?from&to&lang` (`report.export`, owner only): every order, streamed, Danish Excel format, customer names but no phones. Above 50,000 orders: 422 `EXPORT_TOO_LARGE`.
- `GET …/reports/statements`, `…/statements/:period` and `…/statements/:period.pdf` (owner): monthly statements (`YYYY-MM`). A closed month is made on first view or by the worker's hourly housekeeping, then frozen. The current month answers 409 `STATEMENT_PERIOD_OPEN`. The PDF comes from a small built-in writer (`src/utils/pdf.ts`).

## Admin back-office (F21)

- Everything under `/api/v1/admin` needs an admin sign-in with TOTP. Roles: `super`, `support`, `sales`; the role table is in `src/config/permissions.ts`. There is a separate rate limit (300 requests per minute) and an optional IP allow-list (`ADMIN_IP_ALLOWLIST`: IPs and IPv4 CIDRs, comma-separated, empty = off) → 403 `ADMIN_IP_NOT_ALLOWED`. Write actions take a `reason` (10–500 characters) and are audited.
- `GET /metrics/live`: the dashboard, per business day: orders, GMV, rejection rate, average acceptance time, unaccepted and escalated now, live and paused restaurants, failed deliveries, open complaints. `GET /search?q=`: order number, phone (any Danish spelling), email, name, CVR, slug or id. Sections the role does not cover are `null`.
- `GET /merchants`, `/restaurants`, `/checkouts`, `/customers` (paged) and their `/:id` detail. `GET /checkouts/:id` has every order, assignment, collection and refund, plus a merged **timeline** (status changes, deliveries, payments, messages sent, audit entries, complaints).
- `POST /customers/:id/block {reason, blockPhone}` and `…/unblock`: no login, refresh or ordering; `blockPhone` also refuses guest checkouts with the number.
- `/complaints` (support): open from an order, checkout, customer or restaurant; assign; add notes; resolve with a resolution. Uses an optimistic `version`.
- Super admins:
  - `/cuisines`; `/banners` (public `GET /api/v1/banners?city=`); `/service-areas` (public `GET /api/v1/service-areas/check?postcode=`). Once an area is active, discovery with `postcode` outside every area returns `serviceArea.available: false` and no restaurants.
  - `GET /settings` and `PUT /settings/:key {value | null, version, reason}`: the typed platform settings (`src/config/settings.ts`), which apply everywhere within 15 s.
  - `/admin-users`: change a role or revoke access; never yourself or the last super admin. New admins: `npm run admin:create`.
- **Act as support:**
  - `POST /support-sessions {restaurantId, reason}` (super, support) returns a 30-minute session. Send `X-Support-Session: <id>` on that restaurant's merchant routes to edit the profile, hours, pause, zones and menu, and to read orders and reports. Staff, money and order actions answer 403.
  - Each change is tagged with the session in the activity log, and the owners get an email and an in-app message.
  - Afterwards the routes answer 403 `SUPPORT_SESSION_EXPIRED`. End a session early with `DELETE /support-sessions/:id`.

## Privacy & GDPR (F22)

- `PII_REGISTRY` in `src/config/privacy.ts` lists every table and what happens to each personal column (deleted with the account, wiped, or kept with a reason) and how long it is kept. A unit test fails when a new table or a column that looks personal is not classified.
- `GET|PUT /api/v1/me/consents`: analytics and marketing choices, stored as history with the consent text's version.
- `POST /me/exports {password | otp}` → 202. The worker makes an encrypted JSON of everything about the account; it can be downloaded via `GET /me/exports/:id/download` for 24 h (an email and in-app message say when it is ready).
- `DELETE /me {password | otp}`: closes the account and anonymises it. Name → "Slettet bruger"; contact data, addresses, messages and sessions removed; orders kept for bookkeeping without name, phone, address or notes. Refused while orders are open, for owners and for admins.
- For `otp`, request a code with `POST /auth/otp/request {phone: <verified phone>, purpose: "reauth"}`.
- Restaurants see a customer's phone and full address until 24 h after the order closed; after that, masked phone and street only.
- The worker's hourly retention sweep:
  - guest contact data after 12 months;
  - messages after 12 months;
  - published events after 30 days;
  - unused guest push subscriptions after 90 days;
  - expired exports;
  - any unfinished deletion. ⚖️ The periods need legal confirmation.

## Reviews & favourites (F23)

- `POST /api/v1/orders/:orderId/review {rating, comment?}`: the order's customer, once per completed order, within 14 days; editable for 48 h with `PATCH /reviews/:id`. `GET /me/reviews` lists your own.
- A comment with a phone number, email, link or swear word waits for an admin (`pending`); otherwise it is public at once.
- `GET /restaurants/:slug/reviews?cursor`: public, newest first. Authors show as "Anna J." ("Anonym kunde" after account deletion).
- The rating (`{average, count}`) covers the last 12 months and appears from 5 reviews. It shows on discovery cards, search, the restaurant page and favourites, and is recounted on every change and hourly by the worker.
- Restaurants (owner, manager) can only read and reply: `GET /merchant/restaurants/:rid/reviews` and `POST …/reviews/:reviewId/reply`. No route changes, hides or deletes a review.
- `POST /reviews/:id/report {reason}`: any signed-in user, once per review. Admins (`admin.review.moderate`) publish or hide reviews with a reason via `/admin/reviews`.
- `GET|POST /me/favorites`, `DELETE /me/favorites/:restaurantId`.
- `POST /orders/:orderId/reorder` copies an order's lines into the cart; lines that can no longer be ordered come back in `reorder.skipped`.
- The demo seed adds 5 reviews to Demo Pizzeria (rating 4.2), plus a completed order for the demo customer to review in Postman.

## POS terminal integration (F24)

- Terminal vendors plug in as adapters (`src/integrations/pos/terminal-provider.ts`). The vendor is not chosen yet (D2), so development uses a **sandbox adapter** for provider `default`. To enable it, set `POS_SANDBOX_WEBHOOK_SECRET` in `.env` (see `.env.example`; not allowed in production). Without an adapter everything works as before, with staff recording "paid by terminal".
- Owners connect a verified terminal: `POST /api/v1/merchant/pos-devices/:id/connect {terminalId, restaurantId, credentials?}`. Credentials are stored encrypted.
- Transactions arrive by signed webhook (`POST /api/v1/webhooks/pos/:provider`) and by the worker's import every 10 minutes. Each one is stored once.
- They are matched to orders paid by terminal: by reference (order number or receipt reference), or by the same amount within ±10 minutes of when staff recorded the payment. Amounts never change.
- Owners and managers work the rest in `GET /merchant/restaurants/:rid/terminal-transactions?matched=false`, which suggests matching orders, with `…/:txId/match {orderId}` and `…/:txId/unmatch`.
- The demo seed connects the demo terminal and leaves one card payment to match by hand.

## Online payments (F25)

- Card and MobilePay/Vipps through a payment provider (PSP) adapter (`src/integrations/payments/payment-provider.ts`). The provider is not chosen yet (D11), so development uses a **sandbox provider** `default`. To enable it, set `PAYMENTS_SANDBOX_WEBHOOK_SECRET` in `.env` (see `.env.example`; not allowed in production).
- Online methods also need the platform setting `payments.online_enabled = 1` (off by default) and a restaurant account with charges enabled. Owners connect it with `POST /api/v1/merchant/restaurants/:rid/payment-account/onboarding-link` and check it with `GET …/payment-account`. Cash on delivery and at pickup work as before.
- Each restaurant order is its own charge on the restaurant's own account. There is no platform fee, and card data never reaches the API (hosted pages).
- Online orders wait as `awaiting_payment`, invisible to the restaurant, until the provider's signed webhook (`POST /api/v1/webhooks/payments/:provider`) confirms payment. Unpaid after 30 minutes → `payment_expired`. Customers poll `GET /api/v1/checkouts/:id/payment-status` after the redirect.
- Refunds go through the provider: the restaurant's refund endpoint for online orders, and `POST /api/v1/admin/orders/:id/refunds` for support. Rejected or cancelled paid orders are refunded automatically.
- The worker expires unpaid orders every minute and reconciles against the provider nightly; mismatches are flagged for review.
- The demo seed gives Demo Pizzeria an enabled sandbox account.

## Production gaps closed (migration 0029)

- **Customer problem reports (C11).** `GET/POST /api/v1/orders/:orderId/complaints`.
  - Customers and guests (by checkout phone) can report up to 14 days after the order, with one open case per order.
  - The message must be 10–2000 characters, and each customer or phone can send 5 reports an hour.
  - Each report opens an admin complaint with `source: customer`.
- **Admin invitations (SA02).** Super admins use `/api/v1/admin/admin-invites` (list, invite, resend, revoke).
  - The worker emails `/admin-invite?token=` (valid 72 h).
  - The invitee calls `POST /auth/admin-invite/enrol`, which returns a TOTP secret, then `POST /auth/admin-invite/accept` with a code and password. These routes use the same IP allow-list as /admin.
- **Maintenance mode (SA03).** Setting `platform.maintenance = 1`.
  - `POST /checkouts` then answers 503 `MAINTENANCE` with `Retry-After`.
  - Public `GET /api/v1/status` returns `{maintenance}` and is cached for 15 s.
- **Notification preferences (M20).** `GET/PUT /api/v1/me/notification-preferences` with `{escalationSms, newOrderPush}`.
  - The worker respects them.
  - If every recipient of an escalation opts out, all of them still get it.
- **Platform-wide lists.**
  - `GET /admin/pos-devices` (AD12).
  - `GET /admin/payments/sessions` and `GET /admin/payments/accounts` (SA08, `admin.payment.read`).
  - `GET /admin/statements` (SA09, `admin.statement.read`).
- **Merchant filters.**
  - Orders: `?q=&fulfilment=&payment=` (P03).
  - Terminal transactions: `?from=&to=` (P06).
  - Reviews: `?rating=&unanswered=` (M15).
  - Activity: `?actor=` (M19).
- **Merchant changes.**
  - Rename a kitchen screen: `PATCH /merchant/restaurants/:rid/devices/:deviceId` (M14).
  - Refunds take an optional `method` (P07).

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

| Feature                                     | Status                          |
| ------------------------------------------- | ------------------------------- |
| F01 Foundation                              | ✅ done                         |
| F02 Authentication                          | ✅ done                         |
| F03 Authorization (RBAC) & tenant isolation | ✅ done                         |
| F04 Audit log                               | ✅ done                         |
| F05 Merchant onboarding                     | ✅ done                         |
| F06 Restaurant profile, hours & status      | ✅ done                         |
| F07 Uploads (logo, cover, images)           | ✅ done                         |
| F08 Menu management                         | ✅ done                         |
| F09 Addresses & geocoding                   | ✅ done                         |
| F10 Delivery zones                          | ✅ done                         |
| F11 Discovery                               | ✅ done                         |
| F12 Cart                                    | ✅ done                         |
| F13 Checkout                                | ✅ done                         |
| F14 Order lifecycle & real-time             | ✅ done                         |
| F15 Staff management                        | ✅ done                         |
| F16 Delivery operations                     | ✅ done                         |
| F17 Payments (cash on delivery)             | ✅ done                         |
| F18 Notifications                           | ✅ done                         |
| F19 Kitchen (KDS) endpoints                 | ✅ done                         |
| F20 Merchant reports                        | ✅ done                         |
| F21 Admin back-office                       | ✅ done                         |
| F22 Privacy & GDPR                          | ✅ done                         |
| F23 Reviews & favourites                    | ✅ done                         |
| F24 POS integration                         | ✅ done                         |
| F25 Online payments                         | ✅ done                         |
| F26 Menu filters, price & rating            | ✅ done                         |
| F27 Restaurant coupons                      | ✅ done                         |
| F28 Combos / meal deals                     | ✅ done                         |
| F29 DAC7 yearly export                      | ✅ done                         |
| F30 Production hardening (A–C)              | ✅ done (D: provider decisions) |

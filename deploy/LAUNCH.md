# Restaurant Starpay launch

## Deployment

- Use a clean production checkout. Keep development .env files off the server. Supply backend settings from .env.production.example through a secret manager. Keep the JWT, encryption and push keys stable across restarts and replicas. Back up the encryption key separately.
- Validate the populated backend settings with `node --import tsx src/scripts/check-launch.ts path-to-private-file` after npm ci. This checks configuration only. Confirm mailboxes, address lookup, object storage permissions, SMS delivery and alert routing separately.
- Use managed PostGIS and Redis on private connections. Take a backup and verify a restore into a separate database before applying migrations. In backend run npm ci, npm run build and npm run db:migrate:prod once. Start npm run start and npm run start:worker under service supervision. Never run demo seed scripts against a live database. After each migration run scripts/db-roles.sql as a superuser: the API signs in as rdk_app, the worker as rdk_maintenance and migrations as rdk_migrator, so a leaked API credential cannot alter the audit log.
- Redis holds the job queues: set a password, maxmemory-policy noeviction and appendonly yes. While Redis is down general requests pass without a rate limit, sign-in answers 503 and nothing waits for it.
- Set up the file storage and the mail server as described under Cloudflare R2 and SendPulse below. Then try both, and SMS, for real: `npm run check:services -- path-to-private-file --email you@example.dk --sms +4512345678`. It prints what is wrong and removes its test files.
- With SENTRY_DSN set, errors the API and worker log also arrive in Sentry, without query parameters. Add an alert rule there.
- Bind the public proxy to ports 80 and 443. The Caddyfile (next to this guide) assumes one proxy on the same machine. Restrict ports 3000 and 4000 to local traffic. Point restaurant.starpay.dk at this host after confirming DNS ownership. Verify the API locally at /health/ready on port 4000 before building frontend.
- The API may also have its own address, such as https://restaurant-api.starpay.dk. Then set API_PUBLIC_URL to it, COOKIE_DOMAIN=.starpay.dk and the frontend's NEXT_PUBLIC_API_URL to the same address; without COOKIE_DOMAIN every change after sign-in is refused (CSRF_INVALID). Every site under that domain then receives the session cookies, so host only trusted ones there. Forward /socket.io (websockets) to the API as well.
- TRUST_PROXY is the number of proxies in front of the API: 1 for Caddy alone or a Cloudflare Tunnel straight to the API, 2 for Cloudflare in front of a proxy on the server that passes X-Forwarded-For on. Too low and all visitors share one rate limit.
- Set the frontend production variables (its .env.production) before npm ci and npm run build, and check them with `npm run check:launch` there. The live API must be running and reachable during that build, or sitemap.xml is built without the restaurants. Confirm the support address and map service. Start npm run start on port 3000. Verify HTTPS, sign-in, websocket updates, customer and merchant pages and an authenticated order. Monitor API errors, failed jobs and payment discrepancies. Roll back to the previous compatible application image if checks fail.
- Keep online ordering disabled until the provider is approved and tested. Keep the legal approval flag false until the published text has been approved.

## Direct merchant payments

The selected model uses [Stripe Connect direct charges](https://docs.stripe.com/connect/direct-charges). A cart can contain several restaurants. Each online order has a separate hosted Checkout page on its restaurant's connected account. The next page becomes available on the order screen after the previous payment settles. Paid orders proceed independently. The original 30-minute payment window applies across all pages. Keep the worker running to close unpaid sessions.

### Test mode

1. In an isolated development environment, clear PAYMENTS_SANDBOX_WEBHOOK_SECRET and configure STRIPE_TEST_KEY and STRIPE_CONNECT_WEBHOOK_SECRET privately. The adapter rejects live keys and production mode. Restart the API and worker.
2. Forward Stripe **connected account** test events to /api/v1/webhooks/payments/stripe. Subscribe to account.updated, checkout.session.completed, checkout.session.expired, checkout.session.async_payment_succeeded, checkout.session.async_payment_failed, refund.created, refund.updated and charge.dispute.created. Use the signing secret for this destination. Match the event version to the installed SDK.
3. Onboard two test restaurants through their merchant payment account screens. Verify each account can accept the intended payment methods in DKK. Enable payments.online_enabled only in that test environment. Verify card and MobilePay separately.
4. Confirm both receipts, individual webhook releases, cancellation of the second payment, retries, refunds and reconciliation. A browser redirect alone never marks an order paid. Test-mode accounts and data must remain separate from production.
5. The live adapter is disabled by default. Only after provider acceptance, configure STRIPE_LIVE_KEY and STRIPE_LIVE_WEBHOOK_SECRET separately in production, remove all sandbox and test values and set STRIPE_LIVE_ENABLED=true on both API and worker. Leave payments.online_enabled off until merchant onboarding and webhook checks pass. Never copy test account records into production. Confirm production credentials, settlement, fees, dispute handling, monitoring, legal copy and physical terminal support before launch.

## Pilot acceptance

Use two approved restaurants with licensed menus and images. First verify independent test-mode charges, partial declines, duplicate notifications, late payments, partial refunds and reconciliation. Confirm restaurant A cannot view restaurant B's customer details. Verify kitchen printing, delivery tracking, notifications, support and actual settlement per merchant before expanding. Obtain approval before any live charge.

## CI across the two repositories

The frontend workflow checks out the backend next to the frontend. Publish the backend seed changes first. The default backend branch is main. Set the frontend repository variable BACKEND_REF to the reviewed backend commit SHA when available. For a private backend, configure BACKEND_READ_TOKEN with read-only contents access to that repository. Run cross-repository checks only on trusted code. Fork pull requests without access to this secret need a trusted rerun.

Playwright uses a fresh demo database with the --e2e flag on the seed command for all-day opening hours. The --reset flag is for throwaway test data only. A real pilot must use separate production accounts, credentials and menus.

## Cloudflare R2 (images)

All images go to R2, straight from the browser or the app. Every restaurant has its own folder, named after it: `restaurants/<name>-<end of its id>/logo`, `cover`, `menu`, `combos` and `complaints`. Images of the platform are in `platform/`.

1. R2 > Create bucket, twice, both with the location _Specify jurisdiction: European Union_ (it cannot be changed later): one private (S3_BUCKET, e.g. starpay-private) and one for the images everyone sees (S3_PUBLIC_BUCKET, e.g. starpay-media). R2 opens a bucket as a whole, so complaint photos and originals must not share one with public images. The API refuses to start with one bucket.
2. Public bucket > Settings > Custom Domains > Add, e.g. media.starpay.dk. The domain must be on the same Cloudflare account. This is MEDIA_PUBLIC_BASE_URL. Never connect a domain or r2.dev to the private bucket.
3. Private bucket > Settings > CORS Policy:

   ```json
   [
     {
       "AllowedOrigins": ["https://restaurant.starpay.dk"],
       "AllowedMethods": ["PUT"],
       "AllowedHeaders": ["content-type"],
       "MaxAgeSeconds": 3600
     }
   ]
   ```

4. R2 > Manage API tokens > Create: _Object Read & Write_, for these two buckets only. It gives S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY (shown once). S3_ENDPOINT is `https://<account id>.eu.r2.cloudflarestorage.com`.
5. Optional backstop: private bucket > Settings > Object lifecycle rules, delete `originals/` after 30 days. The worker already deletes originals after 7 days.

## SendPulse (email)

1. Activate the SMTP service in SendPulse. They review a new account first, which can take a day.
2. Verify the sender domain with the SPF and DKIM records SendPulse shows. EMAIL_FROM must use that domain. A domain has one SPF record: add SendPulse to an existing one instead of making a second.
3. Copy server, login and SMTP password (not the password of the account) to SMTP_HOST, SMTP_USER and SMTP_PASSWORD. SMTP_PORT is 465; use 587 if the server's host blocks 465. Both are encrypted, and the login is never sent without TLS.
4. Choose a paid plan before the launch: the free one stops at 50 emails an hour, and sign-up codes and receipts share that limit.
5. Turn off click tracking if it is on: it rewrites the links for password resets and invitations through SendPulse's servers.
6. Sign a data processing agreement and name SendPulse in the privacy policy.

Mail that cannot be delivered to SendPulse is tried again from the queue. Watch failed jobs in the worker metrics.

## Admin sign-in (2FA)

Admins always need a 6-digit code in production. DEV_SKIP_ADMIN_TOTP=true turns the code off for local development only. The API refuses to start with it when NODE_ENV=production, so leave it out or set it to false.

- First super admin: run `npm run admin:create:prod -- --email <email> --role super --first <name> --last <name>` on the live server, in a private terminal. Scan the QR code with an authenticator app and save the password. Both are shown once.
- Other admins: invite them under Admin > Admin-brugere. The link in the email opens a page with their own QR code.

## Phone code at checkout (SMS)

Customers and guests always confirm their mobile number with an SMS code in production. DEV_SKIP_PHONE_OTP=true turns the code off for local development only. The API refuses to start with it when NODE_ENV=production, so leave it out or set it to false. Production needs a working SMS provider (GATEWAYAPI_TOKEN).

## Mobile API and rollback

Apply migrations 0033 and 0034 before starting the updated API and worker. 0034 adds the storage folder of a restaurant. Uploads changed from a form POST to a signed PUT: release the API and the website together, and use app builds from this version on (older ones cannot send complaint photos). Files stored earlier keep working.

Apply migration 0032 before starting the updated API and worker (banner, cuisine, app and combo images). It only relaxes two columns and adds cuisines.id, so the previous API keeps working on it. Afterwards a super admin uploads the banners and app images under Admin > Bannere, billeder & køkkener.

Apply migration 0031 before starting the updated API and worker. It adds native_devices and native_tickets. To roll back, stop new native registrations, restore the previous compatible API and worker together and retain the additive tables until retention review. Keep the old web app available. Delete or expire old device mappings before re-enabling sends.

- Send X-RDK-Client: native without browser session cookies. Use POST /api/v1/mobile/auth/login, refresh and logout. Serialize refresh attempts per device. Use the refreshToken body for rotation and logout without an expired Authorization header. GET /api/v1/me/session uses Bearer access. Use /api/v1/auth/logout-all with current Bearer for all devices.
- For Google open /api/v1/auth/google/start with mobileChallenge (base64url SHA-256 of the app verifier). The verified HTTPS /login/google link carries a fragment code for 60 seconds. Exchange it once at /api/v1/mobile/auth/google/exchange. Never log fragments, verifiers or tokens.
- Store the X-Cart-Token response header for guest cart requests and send it on merge. Request guest_checkout OTP through /api/v1/auth/otp/request and verify at /api/v1/mobile/auth/otp/verify. Send X-Guest-Token for guest reads. Socket.IO handshake auth accepts token or guestToken. Rejoin rooms and fetch the current checkout on reconnect.
- Register a device only after push permission. Remove it on opt-out. Use EXPO_ACCESS_TOKEN on the worker for protected Expo projects. Check receipts, expired-token cleanup and localization on physical devices.
- GPS is accepted only after pickup. Publish no more than once every five seconds. Stop on reassignment or completion. Samples become stale at 90 seconds and expire from Redis after five minutes. ETA uses straight line distance and is approximate. Do not persist GPS keys in analytical logs.
- GET /api/v1/admin/metrics/worker needs dashboard permission. Alert if offline for 90 seconds, queue delay exceeds 120 seconds or failures increase. Monitor payment expiry and reconciliation logs independently.

Set DELIVERY_GPS_ENABLED=true only after consent and map configuration are reviewed. Set EXPO_PUSH_ENABLED=true on both API and worker after device tests. Both default off under NODE_ENV=production. Set either switch to false and restart the affected processes to disable it independently. Device deletion and local cleanup stay available.

## CVR register

- Applicants choose between a lookup in the official register (Virk, Erhvervsstyrelsen) and typing the company details. Without a register login everything still works: every company is then checked by hand.
- To switch lookups on, fill in CVR_API_USER and CVR_API_PASSWORD, then set CVR_PROVIDER=virk and restart the API. With virk and an empty login the API refuses to start.
- Check it once after the launch: sign in as a new owner, open /merchant/apply and look up 24256790 (Novo Nordisk A/S). Do not send the application.
- If the log says `CVR register unavailable`: HTTP 401 means a wrong or revoked login; TimeoutError means the server cannot reach distribution.virk.dk on port 80. Allow that outgoing connection.
- The register answers on plain HTTP only, so its login travels unencrypted. It only gives read access to public company data; never reuse that password elsewhere.

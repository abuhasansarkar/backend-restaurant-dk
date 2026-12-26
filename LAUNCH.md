# Restaurant Starpay launch

## Deployment

- Use a clean production checkout. Keep development .env files off the server. Supply backend settings from .env.production.example through a secret manager. Keep the JWT, encryption and push keys stable across restarts and replicas. Back up the encryption key separately.
- Validate the populated backend settings with `node --import tsx src/scripts/check-launch.ts path-to-private-file` after npm ci. This checks configuration only. Confirm mailboxes, address lookup, object storage permissions, SMS delivery and alert routing separately.
- Use managed PostGIS and Redis on private connections. Take a backup and verify a restore into a separate database before applying migrations. In backend run npm ci, npm run build and npm run db:migrate:prod once. Start npm run start and npm run start:worker under service supervision. Never run demo seed scripts against a live database.
- Bind the public proxy to ports 80 and 443. The Caddyfile assumes one proxy on the same machine. Restrict ports 3000 and 4000 to local traffic. Point restaurant.starpay.dk at this host after confirming DNS ownership. Verify the API locally at /health/ready on port 4000 before building frontend.
- Set the frontend production variables before npm ci and npm run build. Confirm the support address and map service. Start npm run start on port 3000. Verify HTTPS, sign-in, websocket updates, customer and merchant pages and an authenticated order. Monitor API errors, failed jobs and payment discrepancies. Roll back to the previous compatible application image if checks fail.
- Keep online ordering disabled until the provider is approved and tested. Keep the legal approval flag false until the published text has been approved.

## Direct merchant payments

The selected model uses [Stripe Connect direct charges](https://docs.stripe.com/connect/direct-charges). A cart can contain several restaurants. Each online order has a separate hosted Checkout page on its restaurant's connected account. The next page becomes available on the order screen after the previous payment settles. Paid orders proceed independently. The original 30-minute payment window applies across all pages. Keep the worker running to close unpaid sessions.

### Test mode

1. In an isolated development environment, clear PAYMENTS_SANDBOX_WEBHOOK_SECRET and configure STRIPE_TEST_KEY and STRIPE_CONNECT_WEBHOOK_SECRET privately. The adapter rejects live keys and production mode. Restart the API and worker.
2. Forward Stripe **connected account** test events to /api/v1/webhooks/payments/stripe. Subscribe to account.updated, checkout.session.completed, checkout.session.expired, checkout.session.async_payment_succeeded, checkout.session.async_payment_failed, refund.created, refund.updated and charge.dispute.created. Use the signing secret for this destination. Match the event version to the installed SDK.
3. Onboard two test restaurants through their merchant payment account screens. Verify each account can accept the intended payment methods in DKK. Enable payments.online_enabled only in that test environment. Verify card and MobilePay separately.
4. Confirm both receipts, individual webhook releases, cancellation of the second payment, retries, refunds and reconciliation. A browser redirect alone never marks an order paid. Test-mode accounts and data must remain separate from production.
5. Live payments require separate implementation and approval after the provider tests. Confirm production credentials, settlement, fees, dispute handling, monitoring, legal copy and physical terminal support before launch.

## Pilot acceptance

Use two approved restaurants with licensed menus and images. First verify independent test-mode charges, partial declines, duplicate notifications, late payments, partial refunds and reconciliation. Confirm restaurant A cannot view restaurant B's customer details. Verify kitchen printing, delivery tracking, notifications, support and actual settlement per merchant before expanding. Obtain approval before any live charge.

## CI across the two repositories

The frontend workflow checks out the backend next to the frontend. Publish the backend seed changes first. The default backend branch is feat/f14-f15-orders-staff. Set the frontend repository variable BACKEND_REF to the reviewed backend commit SHA when available. For a private backend, configure BACKEND_READ_TOKEN with read-only contents access to that repository. Run cross-repository checks only on trusted code. Fork pull requests without access to this secret need a trusted rerun.

Playwright uses a fresh demo database with the --e2e flag on the seed command for all-day opening hours. The --reset flag is for throwaway test data only. A real pilot must use separate production accounts, credentials and menus.

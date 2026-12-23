# Restaurant Starpay launch

## Deployment

- Use a clean production checkout. Keep development .env files off the server. Supply backend settings from .env.production.example through a secret manager. Keep the JWT, encryption and push keys stable across restarts and replicas. Back up the encryption key separately.
- Validate the populated backend settings with `node --import tsx src/scripts/check-launch.ts path-to-private-file` after npm ci. This checks configuration only. Confirm mailboxes, address lookup, object storage permissions, SMS delivery and alert routing separately.
- Use managed PostGIS and Redis on private connections. Take a backup and verify a restore into a separate database before applying migrations. In backend run npm ci, npm run build and npm run db:migrate:prod once. Start npm run start and npm run start:worker under service supervision. Never run demo seed scripts against a live database.
- Bind the public proxy to ports 80 and 443. The Caddyfile assumes one proxy on the same machine. Restrict ports 3000 and 4000 to local traffic. Point restaurant.starpay.dk at this host after confirming DNS ownership. Verify the API locally at /health/ready on port 4000 before building frontend.
- Set the frontend production variables before npm ci and npm run build. Confirm the support address and map service. Start npm run start on port 3000. Verify HTTPS, sign-in, websocket updates, customer and merchant pages and an authenticated order. Monitor API errors, failed jobs and payment discrepancies. Roll back to the previous compatible application image if checks fail.
- Keep online ordering disabled until the provider is approved and tested. Keep the legal approval flag false until the published text has been approved.

## Direct merchant payments

The launch requires a single checkout, separate direct charges to restaurants and no platform custody. Confirm eligibility for Denmark, DKK, seller onboarding, payment methods including MobilePay, statement descriptors, fees, dispute handling and refunds in writing before implementation.

- [PayPal multiseller](https://developer.paypal.com/platforms/checkout/standard/customize/multiseller-payments) documents one checkout with separate seller transactions. Evaluate first. Map each purchase unit to the internal payment reference and restaurant. Store capture IDs for refunds. Verify each amount, currency and seller. Reconcile pending or timed-out captures before retrying. A partially completed order must emit individual results. Never translate it to session.completed, which releases every order.
- [Stripe direct charges](https://docs.stripe.com/connect/direct-charges) apply to a single connected account. [Separate charges and transfers](https://docs.stripe.com/connect/separate-charges-and-transfers) create a platform charge, so that alternative falls outside the approved model.
- [Adyen splits](https://docs.adyen.com/marketplaces/split-transactions/split-payments-at-authorization/) allocate a payment across balance accounts. Confirm direct merchant settlement and liability before reconsidering.

## Pilot acceptance

Use two approved restaurants with licensed menus and images. First verify independent test-mode charges, partial declines, duplicate notifications, late payments, partial refunds and reconciliation. Confirm restaurant A cannot view restaurant B's customer details. Verify kitchen printing, delivery tracking, notifications, support and actual settlement per merchant before expanding. Obtain approval before any live charge.

## CI across the two repositories

The frontend workflow checks out the backend next to the frontend. Publish the backend seed changes first. The default backend branch is feat/f14-f15-orders-staff. Set the frontend repository variable BACKEND_REF to the reviewed backend commit SHA when available. For a private backend, configure BACKEND_READ_TOKEN with read-only contents access to that repository. Run cross-repository checks only on trusted code. Fork pull requests without access to this secret need a trusted rerun.

Playwright uses a fresh demo database with the --e2e flag on the seed command for all-day opening hours. The --reset flag is for throwaway test data only. A real pilot must use separate production accounts, credentials and menus.

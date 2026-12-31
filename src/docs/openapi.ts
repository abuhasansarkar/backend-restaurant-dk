import { OpenApiGeneratorV31 } from '@asteasolutions/zod-to-openapi';
import { registry } from './registry.js';
// Path registrations (import for side effects). Add one line per feature.
import './paths/health.docs.js';
import './paths/auth.docs.js';
import './paths/mobile.docs.js';
import './paths/merchant.docs.js';
import './paths/restaurant.docs.js';
import './paths/media.docs.js';
import './paths/combo.docs.js';
import './paths/menu.docs.js';
import './paths/address.docs.js';
import './paths/zone.docs.js';
import './paths/coupon.docs.js';
import './paths/offer.docs.js';
import './paths/discovery.docs.js';
import './paths/cart.docs.js';
import './paths/group-order.docs.js';
import './paths/checkout.docs.js';
import './paths/order.docs.js';
import './paths/order-message.docs.js';
import './paths/loyalty.docs.js';
import './paths/staff.docs.js';
import './paths/delivery.docs.js';
import './paths/payment.docs.js';
import './paths/notifications.docs.js';
import './paths/kitchen.docs.js';
import './paths/report.docs.js';
import './paths/admin-backoffice.docs.js';
import './paths/privacy.docs.js';
import './paths/review.docs.js';
import './paths/complaint.docs.js';
import './paths/terminal.docs.js';
import './paths/online-payments.docs.js';
import './paths/admin.docs.js';

let cached: ReturnType<OpenApiGeneratorV31['generateDocument']> | undefined;

export function buildOpenApiDocument() {
  cached ??= new OpenApiGeneratorV31(registry.definitions).generateDocument({
    openapi: '3.1.0',
    info: {
      title: 'Restaurant DK API',
      version: '0.1.0',
      description:
        'Danish zero-commission multi-vendor food marketplace. Money is integer øre (DKK); timestamps are ISO 8601 UTC. Native clients send X-RDK-Client: native, Authorization: Bearer for signed-in calls and no session cookies. Save X-Cart-Token returned on guest cart creation and echo it until merge. Send the OTP guest token in X-Guest-Token.',
    },
    servers: [{ url: '/' }],
  });
  return cached;
}

/** Minimal docs page using the Scalar CDN bundle (served only when API_DOCS_ENABLED=true). */
export const DOCS_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Restaurant DK API</title>
  </head>
  <body>
    <script id="api-reference" data-url="/api/v1/openapi.json"></script>
    <script src="https://cdn.jsdelivr.net/npm/@scalar/api-reference"></script>
  </body>
</html>`;

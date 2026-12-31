import 'dotenv/config';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { MERCHANT_TERMS_VERSION } from '../../config/onboarding.js';
import { buildOpenApiDocument } from '../../docs/openapi.js';
import { addTests, COLLECTION_CHECKS, type OpenApiDoc, type PostmanItem } from './postman-tests.js';
import { addExamples, addNeeds, assignIds } from './postman-examples.js';
import { productionSafeFolder } from './postman-extras.js';
import { DEMO } from './demo-data.js';

/**
 * Generates the one Postman collection (v2.1) from the OpenAPI document, next to the project
 * folders (the parent of `backend/`):
 *   npm run postman   →   ../restaurant-dk.postman_collection.json
 *   npm run postman -- --examples <newman report.json>   also saves that run's responses as examples
 * Pair it with `npm run db:seed:dev` (demo accounts). Every endpoint in the API docs is included;
 * hand-written example bodies cover the main flows, the rest are derived from the schemas.
 */
/* eslint-disable no-console -- CLI output */

type Json = Record<string, unknown>;
interface Schema {
  type?: string | string[];
  format?: string;
  enum?: unknown[];
  default?: unknown;
  example?: unknown;
  minimum?: number;
  minItems?: number;
  pattern?: string;
  properties?: Record<string, Schema>;
  required?: string[];
  items?: Schema;
  anyOf?: Schema[];
  oneOf?: Schema[];
  allOf?: Schema[];
}
interface Operation {
  summary?: string;
  description?: string;
  tags?: string[];
  parameters?: { name: string; in: string; required?: boolean; schema?: Schema }[];
  requestBody?: { content: Record<string, { schema: Schema }> };
  'x-permissions'?: string[];
  responses?: Record<string, unknown>;
}

const OUT = resolve(import.meta.dirname, '../../../../restaurant-dk.postman_collection.json');
const option = process.argv.indexOf('--examples');
const REPORT = option > 0 ? process.argv[option + 1] : undefined;
const baseUrl = `http://localhost:${process.env.PORT ?? 4000}`;
const email = (local: string) => `${local}@${DEMO.domain}`;

/** Collection variables: settings and demo accounts first, then ids filled in by the requests. */
const variables: Record<string, string> = {
  baseUrl,
  password: DEMO.password,
  adminEmail: email('admin'),
  superAdminEmail: email(DEMO.extraAdmins[0].local),
  supportAdminEmail: email(DEMO.extraAdmins[1].local),
  salesAdminEmail: email(DEMO.extraAdmins[2].local),
  ownerEmail: email('owner'),
  managerEmail: email('manager'),
  cashierEmail: email('cashier'),
  kitchenEmail: email('kitchen'),
  driverEmail: email('driver'),
  customerEmail: email('customer'),
  adminTotpSecret: DEMO.adminTotpSecret,
  slug: 'demo-pizzeria',
  code: '8000',
  cvr: DEMO.applyCvr,
  restaurantId: '',
  burgerRestaurantId: '',
  newRestaurantId: '',
  newPosDeviceId: '',
  merchantId: '',
  applicantMerchantId: '',
  categoryId: '',
  itemId: '',
  variantId: '',
  groupId: '',
  optionId: '',
  specialHoursId: '',
  specialDate: '',
  mediaId: '',
  posDeviceId: '',
  applicationId: '',
  providerId: '',
  savedAddressId: '',
  zoneId: '',
  couponId: '',
  couponVersion: '1',
  couponCode: DEMO.couponCode,
  offerId: '',
  offerVersion: '1',
  offerStartsOn: '',
  offerEndsOn: '',
  cartItemId: '',
  cartComboId: '',
  cartComboChoices: '[]',
  comboId: '',
  comboVersion: '1',
  cartOptionIds: '[]',
  cartLineId: '',
  cartRestaurantId: '',
  groupToken: '',
  groupKey: '',
  participantId: '',
  groupLineId: '',
  complaintPhotoId: '',
  orderItemId: '',
  changeQty: '1',
  loyaltyVersion: '0',
  checkoutExpectedTotal: '0',
  idempotencyKey: 'pm-first-checkout',
  checkoutId: '',
  orderId: '',
  orderVersion: '1',
  staffMembershipId: '',
  inviteId: '',
  deviceId: '',
  pairingCode: '',
  driverUserId: '',
  taskId: '',
  taskAmountDue: '0',
  shiftId: '',
  shiftExpectedCash: '0',
  pushSubscriptionId: '',
  kitchenItemId: '',
  statementPeriod: '',
  adminCustomerId: '',
  exportId: '',
  terminalTxId: '',
  posProvider: 'default',
  terminalOrderId: '',
  webhookBody: '{}',
  posSandboxSecret: 'dev-terminal-sandbox-secret',
  onlineCheckoutId: '',
  onlineOrderId: '',
  paymentSessionId: '',
  paymentWebhookBody: '{}',
  paymentsSandboxSecret: 'dev-payments-sandbox-secret',
  publicReviewId: '',
  reviewOrderId: '',
  reviewId: '',
  complaintId: '',
  complaintVersion: '1',
  cuisineCode: 'nordic-demo',
  platformImageSlot: 'app_login',
  bannerId: '',
  serviceAreaId: '',
  settingKey: 'checkout.max_restaurants',
  settingVersion: '0',
  adminUserId: '',
  adminInviteId: '',
  mobileAccessToken: '',
  mobileRefreshToken: '',
  deliveryOrderId: '',
  orderTotal: '0',
  smokeLat: '55.6731',
  smokeLng: '12.5615',
  maxResponseMs: '3000',
  docsEnabled: 'true',
  supportSessionId: '',
  key: 'order.receipt',
  channel: 'email',
  locale: 'da',
  challengeToken: '',
  totpCode: '',
  csrfToken: '',
  totpStep: '',
  outboxEventId: '1',
  categoryIds: '[]',
  itemIds: '[]',
  categoryOrder: '[]',
  itemOrder: '[]',
};

// ---------- collection scripts (run inside Postman) ----------

const COLLECTION_PRE = [
  '// Ids come from earlier requests: say which one is missing instead of sending a broken URL.',
  "const sent = pm.request.url.toString() + (pm.request.body ? pm.request.body.toString() : '');",
  'const empty = [...new Set((sent.match(/{{\\w+}}/g) || []).map((v) => v.slice(2, -2)))].filter((v) => !pm.variables.get(v));',
  "if (empty.length) console.warn('Empty variable: ' + empty.join(', ') + '. See \"Needs\" in the docs of this request.');",
  '// Cookie sessions + double-submit CSRF: echo the rdk_csrf cookie on every request.',
  "const csrf = pm.collectionVariables.get('csrfToken');",
  "if (csrf) pm.request.headers.upsert({ key: 'x-csrf-token', value: csrf });",
];
const COLLECTION_TEST = [
  "const csrf = pm.cookies.get('rdk_csrf');",
  "if (csrf) pm.collectionVariables.set('csrfToken', csrf);",
  "pm.test('no server error', () => pm.expect(pm.response.code).to.be.below(500));",
  // A CORS preflight is answered before the API: no request id, no problem document.
  "if (pm.request.method !== 'OPTIONS') {",
  ...COLLECTION_CHECKS.map((l) => `  ${l}`),
  '}',
];

const loginTest = (label: string) => [
  "pm.test('logged in', () => pm.response.to.have.status(200));",
  'const b = pm.response.json();',
  `console.log('Signed in as ${label}', b.user && b.user.email);`,
  '// Remember the demo restaurants for the merchant requests.',
  'const restaurants = (b.memberships || []).flatMap((m) => m.restaurants || []);',
  "const pizzeria = restaurants.find((r) => r.name === 'Demo Pizzeria') || restaurants[0];",
  "const burger = restaurants.find((r) => r.name === 'Demo Burger');",
  "if (pizzeria) pm.collectionVariables.set('restaurantId', pizzeria.id);",
  "if (burger) pm.collectionVariables.set('burgerRestaurantId', burger.id);",
  "if (b.memberships && b.memberships[0]) pm.collectionVariables.set('merchantId', b.memberships[0].merchantId);",
];

/**
 * Folders sign in first so each one runs alone. In a full run that is a lot of sign-ins (30 per
 * 15 minutes per IP), so the step is skipped while the right account is still signed in.
 */
const SKIP_IF_SIGNED_IN = (emailVar: string, needs: string[]) => [
  `const email = pm.variables.get('${emailVar}');`,
  `const ready = ${JSON.stringify(needs)}.every((v) => pm.collectionVariables.get(v));`,
  "pm.sendRequest(pm.variables.replaceIn('{{baseUrl}}/api/v1/me/session'), (err, res) => {",
  '  let user;',
  '  try { user = !err && res.code === 200 && res.json().user; } catch (e) { /* not signed in */ }',
  '  if (ready && user && user.email === email) {',
  "    console.log('Already signed in as ' + email + ': skipped');",
  '    pm.execution.skipRequest();',
  '  }',
  '});',
];

const TOTP_PRE = [
  '// Computes the TOTP code from the demo secret (RFC 6238, SHA-1, 30 s, 6 digits).',
  '// A code is accepted once, so after a recent admin sign-in this waits for the next one.',
  "const secret = pm.variables.get('adminTotpSecret');",
  "const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';",
  "let bits = '';",
  "for (const c of secret.replace(/=+$/, '').toUpperCase()) bits += alphabet.indexOf(c).toString(2).padStart(5, '0');",
  "let keyHex = '';",
  "for (let i = 0; i + 8 <= bits.length; i += 8) keyHex += parseInt(bits.slice(i, i + 8), 2).toString(16).padStart(2, '0');",
  'function useCode() {',
  '  const step = Math.floor(Date.now() / 30000);',
  "  const counter = step.toString(16).padStart(16, '0');",
  '  const mac = CryptoJS.HmacSHA1(CryptoJS.enc.Hex.parse(counter), CryptoJS.enc.Hex.parse(keyHex)).toString();',
  '  const offset = parseInt(mac.slice(-1), 16);',
  "  const code = ((parseInt(mac.slice(offset * 2, offset * 2 + 8), 16) & 0x7fffffff) % 1000000).toString().padStart(6, '0');",
  "  pm.collectionVariables.set('totpCode', code);",
  "  pm.collectionVariables.set('totpStep', String(step));",
  '}',
  "const lastStep = Number(pm.collectionVariables.get('totpStep') || 0);",
  'const waitMs = (lastStep + 1) * 30000 - Date.now();',
  'if (waitMs > 0) {',
  "  console.log('Waiting ' + Math.ceil(waitMs / 1000) + ' s for a fresh TOTP code');",
  '  setTimeout(useCode, waitMs + 300);',
  '} else useCode();',
];

/** Response → collection variables, so the next request can use the new id. */
function saveIds(method: string, path: string): string[] {
  const set = (name: string, expr: string) => [
    `{ const v = ${expr}; if (v) pm.collectionVariables.set('${name}', v); }`,
  ];
  const lines: string[] = [];
  const is = (m: string, suffix: string) => method === m && path.endsWith(suffix);
  if (is('POST', '/menu/categories')) {
    lines.push(...set('categoryId', 'b.id'));
    lines.push(
      "pm.collectionVariables.set('categoryIds', JSON.stringify([...JSON.parse(pm.collectionVariables.get('categoryIds') || '[]'), b.id]));",
      "pm.collectionVariables.set('itemIds', '[]');",
    );
  }
  if (is('POST', '/menu/items')) {
    lines.push(...set('itemId', 'b.id'));
    lines.push(...set('variantId', '(b.variants || []).map((x) => x.id).pop()'));
    lines.push(
      "pm.collectionVariables.set('itemIds', JSON.stringify([...JSON.parse(pm.collectionVariables.get('itemIds') || '[]'), b.id]));",
    );
  }
  if (is('POST', '/variants')) lines.push(...set('variantId', 'b.id'));
  if (is('POST', '/menu/modifier-groups')) {
    lines.push(...set('groupId', 'b.id'));
    lines.push(...set('optionId', '(b.options || [])[0] && b.options[0].id'));
  }
  if (is('POST', '/options')) lines.push(...set('optionId', 'b.id'));
  if (is('POST', '/special-hours')) lines.push(...set('specialHoursId', 'b.id'));
  if (is('POST', '/uploads/presign')) lines.push(...set('mediaId', 'b.media && b.media.id'));
  if (is('POST', '/merchant/restaurants')) lines.push(...set('newRestaurantId', 'b.id'));
  // posDeviceId = the verified demo terminal (used by the admin requests); a new one is pending.
  if (is('POST', '/merchant/pos-devices')) lines.push(...set('newPosDeviceId', 'b.id'));
  if (is('GET', '/merchant/pos-devices'))
    lines.push(
      ...set('posDeviceId', '(b.items || b.devices || [])[0] && (b.items || b.devices)[0].id'),
    );
  if (is('POST', '/merchant/applications')) lines.push(...set('applicationId', 'b.id'));
  if (is('GET', '/admin/merchant-applications'))
    lines.push(
      ...set(
        'applicationId',
        "((b.items || []).find((a) => a.status === 'pending') || (b.items || [])[0] || {}).id",
      ),
    );
  if (is('POST', '/merchant/applications') || is('GET', '/merchant/applications/me'))
    lines.push(...set('applicantMerchantId', 'b.merchant && b.merchant.id'));
  if (is('GET', '/merchant/me')) lines.push(...set('merchantId', 'b.merchant && b.merchant.id'));
  if (is('GET', '/addresses/autocomplete'))
    lines.push(...set('providerId', '(b.items || [])[0] && b.items[0].providerId'));
  if (is('POST', '/me/addresses')) lines.push(...set('savedAddressId', 'b.id'));
  if (is('POST', '/me/push-subscriptions')) lines.push(...set('pushSubscriptionId', 'b.id'));
  if (is('POST', '/me/exports')) lines.push(...set('exportId', 'b.id'));
  if (is('GET', '/me/exports'))
    lines.push(...set('exportId', '(b.items || [])[0] && b.items[0].id'));
  // F23: a seeded public review, the demo customer's completed (seeded) order, their new review.
  if (
    method === 'GET' &&
    /\/restaurants\/[^/]+\/reviews$/.test(path) &&
    !path.includes('/merchant/')
  )
    lines.push(...set('publicReviewId', '(b.items || [])[0] && b.items[0].id'));
  if (is('GET', '/me/orders'))
    lines.push(
      ...set(
        'reviewOrderId',
        "((b.items || []).flatMap((c) => c.orders || []).find((o) => o.status === 'completed') || {}).id",
      ),
    );
  if (is('POST', '/review')) lines.push(...set('reviewId', 'b.id'));
  // F24: the seeded open transaction (the one with suggestions) and the order to match it to.
  if (is('GET', '/terminal-transactions')) {
    lines.push(
      'const open = (b.items || []).find((t) => (t.suggestions || []).length > 0);',
      "if (open) { pm.collectionVariables.set('terminalTxId', open.id); pm.collectionVariables.set('terminalOrderId', open.suggestions[0].orderId); }",
    );
  }
  if (is('POST', '/delivery-zones')) lines.push(...set('zoneId', 'b.id'));
  // F28: the combo created in "7", and its version for the next change.
  if (is('POST', '/menu/combos')) lines.push(...set('comboId', 'b.id'));
  if (/\/menu\/combos(\/\{comboId\}(\/availability)?)?$/.test(path) && method !== 'GET') {
    lines.push(...set('comboVersion', 'b.version && String(b.version)'));
  }
  // F27: the coupon created in "7b", and its version for the next change.
  if (is('POST', '/coupons')) lines.push(...set('couponId', 'b.id'));
  if (/\/coupons(\/\{couponId\}(\/(activate|deactivate))?)?$/.test(path) && method !== 'GET') {
    lines.push(...set('couponVersion', 'b.version && String(b.version)'));
  }
  // F42: the offer created in "7b", and its version for the next change.
  if (is('POST', '/offers')) lines.push(...set('offerId', 'b.id'));
  if (/\/offers(\/\{offerId\}(\/(pause|resume))?)?$/.test(path) && method !== 'GET') {
    lines.push(...set('offerVersion', 'b.version && String(b.version)'));
  }
  if (path.startsWith('/api/v1/cart') && !path.endsWith('/slots')) {
    // The newest line and its restaurant, for the line and group requests.
    lines.push(
      'const g = (b.groups || [])[0];',
      "if (g) { pm.collectionVariables.set('cartRestaurantId', g.restaurant.id); const l = g.lines[g.lines.length - 1]; if (l) pm.collectionVariables.set('cartLineId', l.id); }",
    );
  }
  // F39: the shared list; the key and the line belong to the person who joined.
  if (path.startsWith('/api/v1/cart/restaurants/') && path.endsWith('/group'))
    lines.push(...set('groupToken', '(b.groupOrders || [])[0] && b.groupOrders[0].token'));
  if (is('POST', '/group-orders/{token}/join'))
    lines.push(...set('groupKey', 'b.key'), ...set('participantId', 'b.me && b.me.id'));
  if (is('POST', '/group-orders/{token}/items'))
    lines.push(
      ...set(
        'groupLineId',
        '((b.lines || []).find((l) => b.me && l.participantId === b.me.id) || {}).id',
      ),
    );
  // F32, F40
  if (is('POST', '/complaints/photos')) lines.push(...set('complaintPhotoId', 'b.id'));
  if (path.endsWith('/loyalty'))
    lines.push(...set('loyaltyVersion', 'String(b.program ? b.program.version : 0)'));
  if (is('POST', '/checkouts/quote'))
    lines.push(
      ...set('checkoutExpectedTotal', '(b.groups || [])[0] && String(b.groups[0].totalOre)'),
    );
  if (is('POST', '/api/v1/checkouts')) {
    lines.push(...set('checkoutId', 'b.id'));
    lines.push(...set('orderId', '(b.orders || [])[0] && b.orders[0].id'));
    lines.push(...set('orderVersion', '(b.orders || [])[0] && String(b.orders[0].version)'));
    lines.push(
      ...set('orderTotal', '(b.orders || [])[0] && String(b.orders[0].totalOre)'),
      // The delivery order goes on to the restaurant (4b), the driver (4d) and the cash count (4e).
      "if (b.orders[0].fulfilment === 'delivery') pm.collectionVariables.set('deliveryOrderId', b.orders[0].id);",
    );
  }
  if (path.startsWith('/api/v1/merchant/') && is('GET', '/orders')) {
    // The order placed in "2d · Checkout"; without it a new delivery order, else the oldest one.
    lines.push(
      'const list = b.items || [];',
      "const order = list.find((o) => o.id === pm.collectionVariables.get('deliveryOrderId')) || list.find((o) => o.status === 'placed' && o.fulfilment === 'delivery') || list[0];",
      "if (order) { pm.collectionVariables.set('orderId', order.id); pm.collectionVariables.set('orderVersion', String(order.version)); }",
    );
  }
  // Staff (F15): the demo driver is the one whose roles are changed and who is (de)activated.
  if (path.startsWith('/api/v1/merchant/') && is('GET', '/staff'))
    lines.push(
      ...set(
        'staffMembershipId',
        "((b.members || []).find((m) => m.email === pm.variables.get('driverEmail')) || {}).membershipId",
      ),
    );
  if (is('POST', '/staff/invites')) lines.push(...set('inviteId', 'b.id'));
  if (is('POST', '/devices')) {
    lines.push(...set('deviceId', 'b.device && b.device.id'));
    lines.push(...set('pairingCode', 'b.pairingCode'));
  }
  if (is('POST', '/pairing-code')) lines.push(...set('pairingCode', 'b.pairingCode'));
  // Delivery (F16): the demo driver, the task and the shift; the amount due for "complete".
  if (is('GET', '/drivers'))
    lines.push(
      ...set(
        'driverUserId',
        "((b.items || []).find((d) => d.firstName === 'Driver') || (b.items || [])[0] || {}).userId",
      ),
    );
  if (is('POST', '/assign')) lines.push(...set('taskId', 'b.assignment && b.assignment.id'));
  if (is('GET', '/api/v1/delivery/tasks')) {
    lines.push(...set('taskId', '(b.items || [])[0] && b.items[0].id'));
    lines.push(
      ...set(
        'taskAmountDue',
        '(b.items || [])[0] && b.items[0].payment && String(b.items[0].payment.amountDueOre)',
      ),
    );
  }
  if (method === 'GET' && path === '/api/v1/delivery/tasks/{taskId}')
    lines.push(...set('taskAmountDue', 'b.payment && String(b.payment.amountDueOre)'));
  if (is('POST', '/shifts/start')) lines.push(...set('shiftId', 'b.id'));
  // Payments (F17): the shift to count and the cash it should hold.
  if (path.startsWith('/api/v1/merchant/') && is('GET', '/shifts')) {
    lines.push(...set('shiftId', '(b.items || [])[0] && b.items[0].id'));
    lines.push(
      ...set('shiftExpectedCash', '(b.items || [])[0] && String(b.items[0].cash.expectedOre)'),
    );
  }
  if (path.startsWith('/api/v1/merchant/') && is('GET', '/shifts/{shiftId}'))
    lines.push(...set('shiftExpectedCash', 'b.cash && String(b.cash.expectedOre)'));
  if (is('GET', '/shifts/current'))
    lines.push(...set('shiftId', '(b.items || [])[0] && b.items[0].id'));
  if (path.startsWith('/api/v1/merchant/') && path.includes('/orders/{orderId}'))
    lines.push(
      ...set('orderVersion', 'b.version && String(b.version)'),
      // F34: a line that can be lowered by one.
      'const many = (b.items || []).find((i) => i.qty > 1);',
      "if (many) { pm.collectionVariables.set('orderItemId', many.id); pm.collectionVariables.set('changeQty', String(many.qty - 1)); }",
    );
  if (is('GET', '/reports/statements'))
    lines.push(...set('statementPeriod', '(b.items || [])[0] && b.items[0].period'));
  if (is('GET', '/kitchen/orders/{orderId}/ticket'))
    lines.push(...set('kitchenItemId', '(b.items || [])[0] && b.items[0].id'));
  if (is('GET', '/me/addresses'))
    lines.push(...set('savedAddressId', '(b.items || [])[0] && b.items[0].id'));
  if (is('GET', '/{restaurantId}/menu')) {
    // Fill ids from the existing menu when none were created yet in this session.
    lines.push(
      'const keep = (k, v) => { if (v && !pm.collectionVariables.get(k)) pm.collectionVariables.set(k, v); };',
      'const cat = (b.categories || [])[0]; const item = cat && cat.items[0]; const group = (b.modifierGroups || [])[0];',
      "keep('categoryId', cat && cat.id); keep('itemId', item && item.id);",
      "keep('variantId', item && item.variants[0] && item.variants[0].id);",
      "keep('groupId', group && group.id); keep('optionId', group && group.options[0] && group.options[0].id);",
      '// For the order requests: every category id, and the item ids of the current category.',
      "pm.collectionVariables.set('categoryIds', JSON.stringify((b.categories || []).map((c) => c.id)));",
      "const current = (b.categories || []).find((c) => c.id === pm.collectionVariables.get('categoryId'));",
      "pm.collectionVariables.set('itemIds', JSON.stringify(current ? current.items.map((i) => i.id) : []));",
    );
  }
  // Admin back office (F21).
  if (is('GET', '/admin/restaurants'))
    lines.push(
      "if (!pm.collectionVariables.get('restaurantId')) { const r = (b.items || []).find((x) => x.slug === 'demo-pizzeria'); if (r) pm.collectionVariables.set('restaurantId', r.id); }",
    );
  if (is('GET', '/admin/customers'))
    lines.push(
      ...set(
        'adminCustomerId',
        "((b.items || []).find((c) => c.email === pm.variables.get('customerEmail')) || {}).id",
      ),
    );
  if (
    is('POST', '/admin/complaints') ||
    (method === 'PATCH' && path.includes('/admin/complaints/'))
  )
    lines.push(...set('complaintId', 'b.id'), ...set('complaintVersion', 'String(b.version)'));
  if (method === 'POST' && path.endsWith('/admin/complaints/{id}/messages'))
    lines.push(...set('complaintVersion', 'String(b.version)'));
  if (is('POST', '/admin/banners')) lines.push(...set('bannerId', 'b.id'));
  if (is('POST', '/admin/service-areas')) lines.push(...set('serviceAreaId', 'b.id'));
  if (is('GET', '/admin/settings'))
    lines.push(
      ...set(
        'settingVersion',
        "String(((b.items || []).find((x) => x.key === pm.collectionVariables.get('settingKey')) || { version: 0 }).version)",
      ),
    );
  if (method === 'PUT' && path.includes('/admin/settings/'))
    lines.push(...set('settingVersion', 'String(b.version)'));
  // Your own admin account: the role change and revoke then answer 409 CANNOT_CHANGE_SELF, so the
  // demo never removes a real admin. Put another admin's userId here to try them for real.
  if (is('GET', '/admin/admin-users'))
    lines.push(
      ...set(
        'adminUserId',
        "((b.items || []).find((a) => a.email === pm.variables.get('adminEmail')) || {}).userId",
      ),
    );
  if (is('POST', '/admin/admin-invites')) lines.push(...set('adminInviteId', 'b.id'));
  if (/\/mobile\/auth\/(login|refresh)$/.test(path))
    lines.push(
      ...set('mobileAccessToken', 'b.accessToken'),
      ...set('mobileRefreshToken', 'b.refreshToken'),
    );
  if (is('POST', '/admin/support-sessions')) lines.push(...set('supportSessionId', 'b.id'));
  // F30: the newest event of the list (dead by default) for the replay request.
  if (method === 'GET' && path.endsWith('/admin/outbox'))
    lines.push(...set('outboxEventId', '(b.items && b.items[0] && String(b.items[0].id))'));
  return lines.length
    ? [
        'if (pm.response.code < 300 && pm.response.text()) {',
        '  const b = pm.response.json();',
        ...lines.map((l) => `  ${l}`),
        '}',
      ]
    : [];
}

// ---------- example bodies ----------

const R = '/api/v1/merchant/restaurants/{restaurantId}';
const M = `${R}/menu`;
const Z = `${R}/delivery-zones`;
const C = `${R}/coupons`;
const O = `${R}/offers`;

/** F42: 20 % off the dish the cart uses, 14–17 and 18–22, in a week about two months from now. */
const HAPPY_HOUR = {
  kind: 'percent',
  percent: 20,
  items: [{ itemId: '{{cartItemId}}' }],
  startsOn: '{{offerStartsOn}}',
  endsOn: '{{offerEndsOn}}',
  windows: [
    { from: '14:00', until: '17:00' },
    { from: '18:00', until: '22:00' },
  ],
};
/** Far enough ahead that no other request meets the lower price. */
const OFFER_DAYS = [
  '// A week about two months ahead.',
  'const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);',
  "pm.collectionVariables.set('offerStartsOn', day(60));",
  "pm.collectionVariables.set('offerEndsOn', day(66));",
];

/** Around Demo Pizzeria (Vesterbro): a closed ring, GeoJSON [lng, lat]. */
const FREDERIKSBERG = {
  type: 'Polygon',
  coordinates: [
    [
      [12.515, 55.668],
      [12.545, 55.668],
      [12.552, 55.684],
      [12.52, 55.689],
      [12.505, 55.679],
      [12.515, 55.668],
    ],
  ],
};

const MENU_CSV = [
  'category;sku;name_da;name_en;price;allergens;dietary;variants;modifier_groups',
  'Pasta;PA1;Spaghetti carbonara;Spaghetti carbonara;119;"gluten;eggs;milk";;"Normal=119*;Stor=149";',
  'Pasta;PA2;Penne arrabbiata;Penne arrabbiata;109;gluten;"vegan;spicy_2";;',
  'Desserter;DS1;Tiramisu;Tiramisu;59,50;"gluten;eggs;milk";vegetarian;;',
].join('\n');

/** A JSON body with Postman variables in places where JSON.stringify would quote them. */
const rawJson = (raw: string) => ({ __raw: raw });
const reverseInto = (from: string, to: string) => [
  '// The current order (from the full menu and creates), reversed, so you can see it change.',
  `pm.collectionVariables.set('${to}', JSON.stringify(JSON.parse(pm.collectionVariables.get('${from}') || '[]').reverse()));`,
];

const NT = '/api/v1/admin/notification-templates/{key}/{channel}/{locale}';
/** Around the clock, so orders can be tried at any hour. */
const ALWAYS_OPEN = [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({
  weekday,
  opensAt: '00:00',
  closesAt: '24:00',
}));
/** Web push (F18): a made-up subscription; real ones come from PushManager.subscribe(). */
const PUSH_SUBSCRIPTION = {
  endpoint: 'https://push.example.test/send/postman-demo-browser',
  keys: {
    p256dh:
      'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM',
    auth: 'tBHItJI5svbpez7KI4CCXg',
  },
};
const BODIES: Record<string, unknown> = {
  'POST /api/v1/me/push-subscriptions': PUSH_SUBSCRIPTION,
  'POST /api/v1/me/push-subscriptions/status': PUSH_SUBSCRIPTION,
  'PUT /api/v1/me/notification-preferences': { newOrderPush: true, escalationSms: false },
  'POST /api/v1/orders/{orderId}/complaints': {
    category: 'missing_item',
    message: 'Der manglede en dip i posen. Kan I hjælpe?',
  },
  // The app's API (tokens in the body instead of cookies).
  'POST /api/v1/mobile/auth/login': {
    email: '{{customerEmail}}',
    password: '{{password}}',
    portal: 'customer',
  },
  'POST /api/v1/mobile/auth/refresh': { refreshToken: '{{mobileRefreshToken}}' },
  'POST /api/v1/mobile/auth/logout': { refreshToken: '{{mobileRefreshToken}}' },
  'POST /api/v1/mobile/auth/otp/verify': {
    phone: '+4520123456',
    purpose: 'guest_checkout',
    code: '123456',
  },
  'POST /api/v1/mobile/auth/google/exchange': { code: 'x'.repeat(43), verifier: 'y'.repeat(43) },
  'PUT /api/v1/me/native-device': { token: 'ExponentPushToken[postman-demo-device]', locale: 'da' },
  'POST /api/v1/me/notifications/read': { all: true },
  // No {{variables}} here: Postman would replace them with collection variables.
  [`PUT ${NT}`]: {
    subject: 'Din kvittering fra Restaurant DK',
    body: 'Tak for din bestilling.\n\nKvitteringen ligger også under Mine ordrer.',
  },
  [`POST ${NT}/preview`]: { variables: { name: 'Postman' } },
  'POST /api/v1/auth/register': {
    email: 'new.user@demo.test',
    password: '{{password}}',
    firstName: 'Ny',
    lastName: 'Bruger',
    locale: 'da',
  },
  // The customer: the owner signs in once per merchant folder and is near the login limit.
  'POST /api/v1/auth/login': { email: '{{customerEmail}}', password: '{{password}}' },
  // F23 reviews (the demo customer's session; the admin and owner in their folders).
  'POST /api/v1/orders/{orderId}/review': {
    rating: 5,
    comment: 'Varm pizza og venligt personale. Kommer igen!',
  },
  'PATCH /api/v1/reviews/{id}': { rating: 4 },
  'POST /api/v1/reviews/{id}/report': {
    reason: 'fake',
    note: 'Eksempel fra Postman: anmeldelsen ligner reklame.',
  },
  'POST /api/v1/me/favorites': { restaurantId: '{{restaurantId}}' },
  [`POST ${R}/reviews/{reviewId}/reply`]: { reply: 'Tak for de pæne ord – vi ses igen!' },
  'POST /api/v1/admin/reviews/{id}/hide': { reason: 'Eksempel: skjult under test' },
  'POST /api/v1/admin/reviews/{id}/publish': { reason: 'Eksempel: vist igen efter test' },
  // F24 terminal integration.
  'POST /api/v1/webhooks/pos/{provider}': { __raw: '{{webhookBody}}' },
  'POST /api/v1/webhooks/payments/{provider}': { __raw: '{{paymentWebhookBody}}' },
  'POST /api/v1/admin/orders/{orderId}/refunds': {
    amountOre: 1000,
    reason: 'Goodwill: the drink was missing (support)',
  },
  'POST /api/v1/merchant/pos-devices/{posDeviceId}/connect': {
    terminalId: 'TID-DEMO-0001',
    restaurantId: '{{restaurantId}}',
    credentials: { apiKey: 'sandbox-demo-key' },
  },
  [`POST ${R}/terminal-transactions/{txId}/match`]: { orderId: '{{terminalOrderId}}' },
  // F22 privacy (the demo customer's session).
  'PUT /api/v1/me/consents': { analytics: true, marketing: false, version: '2026-12' },
  'POST /api/v1/me/exports': { password: '{{password}}' },
  // A placeholder on purpose: the demo answers 403 REAUTH_FAILED instead of deleting the demo customer.
  'DELETE /api/v1/me': { password: 'type-your-password-here-to-really-delete' },
  'POST /api/v1/auth/admin/totp/verify': {
    challengeToken: '{{challengeToken}}',
    code: '{{totpCode}}',
  },
  'POST /api/v1/auth/verify-email': { token: 'paste-the-token-from-the-email-in-mailpit' },
  'POST /api/v1/auth/verify-email/code': { email: '{{customerEmail}}', code: '123456' },
  'POST /api/v1/auth/verify-email/resend': { email: '{{customerEmail}}' },
  'POST /api/v1/auth/password/forgot': { email: '{{customerEmail}}' },
  'POST /api/v1/auth/password/reset': {
    token: 'paste-the-token-from-the-email-in-mailpit',
    password: 'Another-Demo-Password-2026',
  },
  'POST /api/v1/auth/otp/request': {
    phone: '+4520123456',
    purpose: 'guest_checkout',
    locale: 'da',
  },
  'POST /api/v1/auth/otp/verify': {
    phone: '+4520123456',
    purpose: 'guest_checkout',
    code: '123456',
  },
  'POST /api/v1/auth/admin-invite/enrol': {
    token: 'paste-the-token-from-the-invite-email-in-mailpit',
  },
  'POST /api/v1/auth/admin-invite/accept': {
    token: 'paste-the-token-from-the-invite-email-in-mailpit',
    code: '123456',
    password: '{{password}}',
    firstName: 'Ida',
    lastName: 'Jensen',
  },
  'POST /api/v1/merchant/applications': {
    cvr: DEMO.applyCvr,
    legalName: 'Ny Restaurant ApS',
    address: { street: 'Nørregade 5', postcode: '1165', city: 'København K' },
    companyPhone: '+4533221100',
    contactEmail: 'kontakt@demo.test',
    pos: { provider: 'default', serialNo: 'SN-DEMO-0002', invoiceNo: 'INV-DEMO-0002' },
    termsVersion: MERCHANT_TERMS_VERSION,
    bankAccount: { regNo: '1234', accountNo: '1234567890' },
  },
  'POST /api/v1/me/addresses': {
    providerId: '{{providerId}}',
    label: 'Arbejde',
    floor: '2',
    door: 'tv',
    instructions: 'Ring på hos receptionen',
  },
  'PATCH /api/v1/me/addresses/{addressId}': { label: 'Kontor', isDefault: true },
  'POST /api/v1/merchant/pos-devices': {
    provider: 'default',
    serialNo: 'SN-PM-{{$timestamp}}',
    invoiceNo: 'INV-PM-{{$timestamp}}',
  },
  'POST /api/v1/merchant/restaurants': { name: 'Demo Sushi' },
  [`PATCH ${R}`]: {
    descriptionDa: 'Napolitansk pizza bagt i stenovn.',
    descriptionEn: 'Neapolitan pizza from a stone oven.',
    phone: '+4533123456',
    cuisines: ['pizza'],
    lastOrderMinutes: 15,
  },
  [`PUT ${R}/opening-hours`]: {
    intervals: ALWAYS_OPEN,
  },
  [`POST ${R}/special-hours`]: { date: '{{specialDate}}', closed: true, note: 'Ferielukket' },
  [`POST ${R}/pause`]: { minutes: 30, reason: 'busy' },
  [`PATCH ${R}/prep-time`]: { minutes: 30 },
  [`POST ${R}/uploads/presign`]: { purpose: 'logo', contentType: 'image/png', size: 20000 },
  [`POST ${M}/categories`]: { nameDa: 'Pasta', nameEn: 'Pasta', availableWindow: null },
  [`PUT ${M}/categories/order`]: rawJson('{\n  "ids": {{categoryOrder}}\n}'),
  [`PATCH ${M}/categories/{categoryId}`]: {
    nameDa: 'Frokostpasta',
    availableWindow: { from: '11:00', until: '15:00' },
  },
  [`PUT ${M}/categories/{categoryId}/items/order`]: rawJson('{\n  "ids": {{itemOrder}}\n}'),
  [`POST ${M}/items`]: {
    categoryId: '{{categoryId}}',
    nameDa: 'Lasagne',
    nameEn: 'Lasagne',
    descriptionDa: 'Hjemmelavet med oksekød og bechamel',
    basePriceOre: 12900,
    dietaryFlags: [],
    variants: [
      { nameDa: 'Normal', priceOre: 12900, isDefault: true },
      { nameDa: 'Stor', priceOre: 15900 },
    ],
    modifierGroupIds: [],
    allergens: {
      items: [
        { code: 'gluten', level: 'contains' },
        { code: 'milk', level: 'contains' },
        { code: 'celery', level: 'may_contain' },
      ],
    },
  },
  [`PATCH ${M}/items/{itemId}`]: { basePriceOre: 13900, descriptionDa: 'Nu med ekstra ost' },
  // F28: the new Lasagne (no options yet) as the part of a combo, normal or large (+20 kr).
  [`POST ${M}/combos`]: {
    nameDa: 'Pastamenu',
    nameEn: 'Pasta deal',
    descriptionDa: 'En lasagne efter eget valg',
    priceOre: 11900,
    categoryId: '{{categoryId}}',
    slots: [
      {
        nameDa: 'Vælg din lasagne',
        nameEn: 'Choose your lasagne',
        minSelect: 1,
        maxSelect: 1,
        choices: [
          { itemId: '{{itemId}}' },
          { itemId: '{{itemId}}', variantId: '{{variantId}}', supplementOre: 2000 },
        ],
      },
    ],
  },
  [`PATCH ${M}/combos/{comboId}`]: rawJson(
    '{\n  "version": {{comboVersion}},\n  "priceOre": 10900\n}',
  ),
  [`POST ${M}/combos/{comboId}/availability`]: { isAvailable: false },
  [`PUT ${M}/items/{itemId}/modifier-groups`]: { groupIds: ['{{groupId}}'] },
  [`PUT ${M}/items/{itemId}/allergens`]: {
    items: [
      { code: 'gluten', level: 'contains' },
      { code: 'milk', level: 'contains' },
    ],
  },
  [`PATCH ${M}/items/{itemId}/availability`]: { soldOutUntil: 'today' },
  [`POST ${M}/items/{itemId}/variants`]: { nameDa: 'Familie', priceOre: 24900 },
  [`PATCH ${M}/items/{itemId}/variants/{variantId}`]: { priceOre: 25900 },
  [`POST ${M}/modifier-groups`]: {
    nameDa: 'Vælg pasta',
    nameEn: 'Choose pasta',
    minSelect: 1,
    maxSelect: 1,
    options: [
      { nameDa: 'Spaghetti', priceDeltaOre: 0 },
      { nameDa: 'Penne', priceDeltaOre: 0 },
      { nameDa: 'Glutenfri pasta', priceDeltaOre: 1500 },
    ],
  },
  [`PATCH ${M}/modifier-groups/{groupId}`]: { nameDa: 'Vælg pastatype' },
  [`POST ${M}/modifier-groups/{groupId}/options`]: { nameDa: 'Tagliatelle', priceDeltaOre: 500 },
  [`PATCH ${M}/modifier-groups/{groupId}/options/{optionId}`]: { priceDeltaOre: 1000 },
  [`PATCH ${M}/modifier-options/{optionId}/availability`]: { isAvailable: false },
  [`POST ${M}/import`]: MENU_CSV,
  'POST /api/v1/cart/items': rawJson(
    '{\n  "itemId": "{{cartItemId}}",\n  "optionIds": {{cartOptionIds}},\n  "qty": 2\n}',
  ),
  'PATCH /api/v1/cart/items/{lineId}': { qty: 3, note: 'Uden løg' },
  'PUT /api/v1/cart/restaurants/{restaurantId}/prefs': {
    fulfilment: 'pickup',
    scheduledFor: null,
    note: 'Jeg henter selv',
  },
  // Vesterbrogade 10 in the fake address provider (ADDRESS_PROVIDER=fake in .env).
  'PUT /api/v1/cart/address': {
    providerId: '0000a0de-0000-4000-8000-000000000002',
    floor: '3',
    door: 'th',
  },
  // Merchant orders (F14): `version` comes from the last response (optimistic locking).
  [`POST ${R}/orders/{orderId}/accept`]: rawJson(
    '{\n  "prepMinutes": 15,\n  "version": {{orderVersion}}\n}',
  ),
  [`POST ${R}/orders/{orderId}/status`]: rawJson(
    '{\n  "to": "preparing",\n  "version": {{orderVersion}}\n}',
  ),
  // Kitchen display (F19): the pickup order placed at the start of the folder.
  [`POST ${R}/kitchen/orders/{orderId}/accept`]: rawJson(
    '{\n  "prepMinutes": 15,\n  "version": {{orderVersion}}\n}',
  ),
  [`POST ${R}/kitchen/orders/{orderId}/status`]: rawJson(
    '{\n  "to": "preparing",\n  "version": {{orderVersion}}\n}',
  ),
  // F34: one less of a line; a replacement also needs `customerAgreed: true`.
  [`POST ${R}/orders/{orderId}/changes`]: rawJson(
    '{\n  "version": {{orderVersion}},\n  "items": [{ "orderItemId": "{{orderItemId}}", "qty": {{changeQty}} }],\n  "customerAgreed": true\n}',
  ),
  // F38
  [`POST ${R}/orders/{orderId}/messages`]: { text: 'Det ordner vi. Maden er klar kl. 18.30.' },
  'POST /api/v1/orders/{orderId}/messages': { text: 'Kan jeg få pizzaen uden løg?' },
  // F40
  [`PUT ${R}/loyalty`]: rawJson(
    '{\n  "version": {{loyaltyVersion}},\n  "active": true,\n  "ordersRequired": 10,\n  "minOrderOre": 5000,\n  "rewardType": "fixed",\n  "rewardAmountOre": 5000,\n  "rewardValidDays": 90\n}',
  ),
  // F39
  'POST /api/v1/cart/restaurants/{restaurantId}/group': { hostName: 'Mette' },
  'PATCH /api/v1/cart/restaurants/{restaurantId}/group': { status: 'open' },
  'POST /api/v1/group-orders/{token}/join': rawJson('{\n  "name": "Anna {{$randomInt}}"\n}'),
  'POST /api/v1/group-orders/{token}/items': rawJson(
    '{\n  "itemId": "{{cartItemId}}",\n  "optionIds": {{cartOptionIds}},\n  "qty": 1\n}',
  ),
  'PATCH /api/v1/group-orders/{token}/items/{lineId}': { qty: 2, note: 'Ekstra ost' },
  // F31
  // F36: the token iOS gave the app (only the iPhone app can make one).
  'POST /api/v1/mobile/auth/apple': {
    identityToken: '<identity token from iOS>',
    nonce: 'replace-with-the-raw-nonce-of-32-characters',
    firstName: 'Mette',
    lastName: 'Hansen',
    locale: 'da',
  },
  'PATCH /api/v1/me/profile': { firstName: 'Mette', lastName: 'Hansen' },
  'POST /api/v1/me/email/change': rawJson(
    '{\n  "email": "ny.{{customerEmail}}",\n  "password": "{{password}}"\n}',
  ),
  'POST /api/v1/me/email/confirm': { code: '123456' },
  // F32
  'POST /api/v1/orders/{orderId}/complaints/photos': { contentType: 'image/jpeg', size: 250000 },
  [`POST ${R}/orders/{orderId}/reject`]: rawJson(
    '{\n  "reason": "too_busy",\n  "note": "Fuld ovn",\n  "version": {{orderVersion}}\n}',
  ),
  'POST /api/v1/orders/{orderId}/cancel': {},
  // Staff (F15)
  'POST /api/v1/merchant/staff/invites': {
    email: email('invitee'),
    firstName: 'Ida',
    locale: 'da',
    roles: [{ restaurantId: '{{restaurantId}}', role: 'cashier' }],
  },
  [`POST ${R}/orders/{orderId}/assign`]: { driverUserId: '{{driverUserId}}' },
  [`POST ${R}/orders/{orderId}/delivery-retry`]: {},
  [`POST ${R}/orders/{orderId}/delivery-close`]: {},
  'POST /api/v1/delivery/shifts/start': { restaurantId: '{{restaurantId}}' },
  [`POST ${R}/orders/{orderId}/mark-paid`]: { method: 'cash', amountOre: 10000 },
  [`POST ${R}/orders/{orderId}/refunds`]: {
    amountOre: 2000,
    reason: 'Manglende dip, refunderet kontant',
  },
  [`POST ${R}/shifts/{shiftId}/reconcile`]: rawJson(
    '{\n  "handedInCashOre": {{shiftExpectedCash}},\n  "note": "Talt ved vagtens slut"\n}',
  ),
  [`POST ${R}/shifts/{shiftId}/adjustments`]: { amountOre: 100, reason: 'Fundet i bilen' },
  'POST /api/v1/delivery/tasks/{taskId}/accept': {},
  'POST /api/v1/delivery/tasks/{taskId}/picked-up': {},
  'POST /api/v1/delivery/tasks/{taskId}/out-for-delivery': {},
  'POST /api/v1/delivery/tasks/{taskId}/complete': rawJson(
    '{\n  "method": "cash",\n  "collectedAmountOre": {{taskAmountDue}}\n}',
  ),
  'PUT /api/v1/delivery/tasks/{taskId}/location': rawJson(
    '{\n  "lat": 55.6744,\n  "lng": 12.564,\n  "accuracy": 10,\n  "at": "{{$isoTimestamp}}"\n}',
  ),
  'POST /api/v1/delivery/tasks/{taskId}/fail': { reason: 'no_answer', note: 'Ringede to gange' },
  'PATCH /api/v1/merchant/staff/{membershipId}/roles': {
    roles: [
      { restaurantId: '{{restaurantId}}', role: 'driver' },
      { restaurantId: '{{burgerRestaurantId}}', role: 'driver' },
    ],
  },
  [`POST ${R}/devices`]: { name: 'Køkkenskærm 1' },
  [`PATCH ${R}/devices/{deviceId}`]: { name: 'Køkkenskærm ved ovnen' },
  'POST /api/v1/auth/device/pair': { code: '{{pairingCode}}' },
  'POST /api/v1/auth/staff/accept-invite': {
    token: 'paste-the-token-from-the-invite-email-in-mailpit',
    firstName: 'Ida',
    lastName: 'Jensen',
    password: '{{password}}',
  },
  'POST /api/v1/admin/orders/{orderId}/cancel': { reason: 'Customer complaint (Postman demo)' },
  // F27: with Demo Pizzeria's welcome coupon (10 %, from 100 kr.).
  'POST /api/v1/checkouts/quote': {
    groups: [
      {
        restaurantId: '{{cartRestaurantId}}',
        fulfilment: 'delivery',
        couponCode: '{{couponCode}}',
      },
    ],
  },
  // expectedTotalOre comes from the quote: a different server total answers 409 PRICE_CHANGED.
  'POST /api/v1/checkouts': rawJson(
    JSON.stringify(
      {
        groups: [
          {
            restaurantId: '{{cartRestaurantId}}',
            fulfilment: 'delivery',
            paymentMethod: 'pay_on_delivery',
            note: 'Ring venligst på',
            couponCode: '{{couponCode}}',
            expectedTotalOre: '__TOTAL__',
          },
        ],
      },
      null,
      2,
    ).replace('"__TOTAL__"', '{{checkoutExpectedTotal}}'),
  ),
  [`POST ${Z}`]: {
    kind: 'polygon',
    name: 'Frederiksberg',
    geojson: FREDERIKSBERG,
    deliveryFeeOre: 3900,
    minOrderOre: 15000,
    extraMinutes: 5,
    priority: 2,
  },
  [`POST ${Z}/test-point`]: { lat: 55.6795, lng: 12.5335 },
  // F27: a second code next to the seeded VELKOMMEN10; deleted at the end of "7b".
  [`POST ${C}`]: {
    code: 'postman-5',
    type: 'fixed',
    amountOre: 500,
    minSubtotalOre: 5000,
    usageLimit: 100,
    perCustomerLimit: 1,
    fulfilment: 'any',
    validUntil: '2030-01-01T00:00:00+01:00',
  },
  [`PATCH ${C}/{couponId}`]: rawJson(
    JSON.stringify({ version: '__V__', amountOre: 1000 }, null, 2).replace(
      '"__V__"',
      '{{couponVersion}}',
    ),
  ),
  // F42: created, tried and deleted at the end of "7b".
  [`POST ${O}/preview`]: HAPPY_HOUR,
  [`POST ${O}`]: { nameDa: 'Happy hour', nameEn: 'Happy hour', ...HAPPY_HOUR },
  [`PATCH ${O}/{offerId}`]: rawJson(
    JSON.stringify({ version: '__V__', percent: 25 }, null, 2).replace(
      '"__V__"',
      '{{offerVersion}}',
    ),
  ),
  [`PATCH ${Z}/{zoneId}`]: { deliveryFeeOre: 3500, name: 'Frederiksberg (kampagne)' },
  'POST /api/v1/admin/restaurants/{id}/menu/import': MENU_CSV,
  'POST /api/v1/admin/sold-terminals/import': [
    'serial_no,invoice_no,sold_to_cvr,sold_at,provider',
    'SN-DEMO-0003,INV-DEMO-0003,12345674,2026-12-01,default',
    'SN-DEMO-0004,INV-DEMO-0004,,2026-12-02,default',
  ].join('\n'),
  'POST /api/v1/admin/merchant-applications/{id}/approve': { note: 'CVR and invoice checked' },
  // F21 back office.
  'POST /api/v1/admin/customers/{id}/block': {
    reason: 'Repeated no-shows (Postman demo)',
    blockPhone: false,
  },
  'POST /api/v1/admin/customers/{id}/unblock': { reason: 'Talked to the customer (Postman demo)' },
  'POST /api/v1/admin/complaints': {
    category: 'late',
    subject: 'The food came an hour late',
    message: 'Customer called: ordered 18:00, arrived 19:05.',
    restaurantId: '{{restaurantId}}',
  },
  'PATCH /api/v1/admin/complaints/{id}': rawJson(
    '{\n  "version": {{complaintVersion}},\n  "status": "resolved",\n  "resolution": "The restaurant offered a voucher"\n}',
  ),
  'POST /api/v1/admin/complaints/{id}/messages': {
    kind: 'support',
    text: 'Called the restaurant; they confirm a driver was ill.',
  },
  'POST /api/v1/admin/cuisines': { code: '{{cuisineCode}}', nameDa: 'Nordisk', nameEn: 'Nordic' },
  // null = the built-in look; upload an image first to choose one.
  'PUT /api/v1/admin/platform-images/{slot}': { imageMediaId: null },
  'PATCH /api/v1/admin/cuisines/{code}': { nameEn: 'New Nordic', sort: 90 },
  'POST /api/v1/admin/banners': {
    titleDa: 'Gratis levering i december',
    titleEn: 'Free delivery in December',
    imageUrl: 'https://images.example.dk/banners/december.jpg',
    linkUrl: '/restauranter',
    startsAt: '2030-12-01T00:00:00+01:00',
    endsAt: '2031-01-01T00:00:00+01:00',
    cities: [],
  },
  'PATCH /api/v1/admin/banners/{id}': { active: false },
  // Inactive, so the demo does not close discovery elsewhere; deleted at the end.
  'POST /api/v1/admin/service-areas': {
    name: 'Postman demo area',
    postcodes: ['1620', '1650', '1700'],
    active: false,
  },
  'PATCH /api/v1/admin/service-areas/{id}': { postcodes: ['1620', '1650', '1700', '1800'] },
  'PUT /api/v1/admin/settings/{key}': rawJson(
    '{\n  "value": null,\n  "version": {{settingVersion}},\n  "reason": "Back to the default (Postman demo)"\n}',
  ),
  'PATCH /api/v1/admin/admin-users/{userId}': {
    role: 'support',
    reason: 'Moved to the support team (Postman demo)',
  },
  'POST /api/v1/admin/admin-users/{userId}/revoke': { reason: 'Left the company (Postman demo)' },
  'POST /api/v1/admin/admin-invites': {
    email: email('new.support'),
    role: 'support',
    firstName: 'Ida',
    lastName: 'Jensen',
    locale: 'da',
    reason: 'New colleague in the support team (Postman demo)',
  },
  'POST /api/v1/admin/admin-invites/{id}/revoke': {
    reason: 'Invited by mistake (Postman demo)',
  },
  'POST /api/v1/admin/support-sessions': {
    restaurantId: '{{restaurantId}}',
    reason: 'The owner asked for help with the menu (Postman demo)',
  },
  'POST /api/v1/admin/merchant-applications/{id}/reject': { reason: 'The invoice does not match' },
};

/** Query parameter examples ("METHOD path name"). */
const QUERY_EXAMPLES: Record<string, string> = {
  // F29: last year (complete); the current year needs override=true and a reason.
  'GET /api/v1/admin/exports/dac7 year': String(new Date().getUTCFullYear() - 1),
  'GET /api/v1/admin/search q': 'demo',
  'GET /api/v1/service-areas/check postcode': '1620',
  'GET /api/v1/banners city': 'København',
  'GET /api/v1/addresses/autocomplete q': 'Søndergade 1',
  'GET /api/v1/addresses/autocomplete postcode': '8000',
  // ~20 m from Søndergade 1, Aarhus (a fake-provider sample address)
  'GET /api/v1/addresses/reverse lat': '56.1552',
  'GET /api/v1/addresses/reverse lng': '10.208',
  'GET /api/v1/addresses/reverse accuracy': '25',
  // Vesterbrogade 10 (the demo customer's home): inside Demo Pizzeria's 3 km zone
  'GET /api/v1/restaurants lat': '55.6731',
  'GET /api/v1/restaurants lng': '12.5615',
  'GET /api/v1/restaurants q': 'pizza',
  'GET /api/v1/restaurants cuisine': 'pizza,burger',
  'GET /api/v1/restaurants maxMinOrder': '15000',
  'GET /api/v1/cart/restaurants/{restaurantId}/slots fulfilment': 'pickup',
  'GET /api/v1/search lat': '55.6731',
  'GET /api/v1/search lng': '12.5615',
  'GET /api/v1/search q': 'margherita',
  'GET /api/v1/restaurants/{slug} lat': '55.6731',
  'GET /api/v1/restaurants/{slug} lng': '12.5615',
  // Vesterbrogade 10: inside the demo 3 km zone
  'GET /api/v1/restaurants/{slug}/delivery lat': '55.6731',
  'GET /api/v1/restaurants/{slug}/delivery lng': '12.5615',
};

/** Pre-request scripts per endpoint. */
const PRE: Record<string, string[]> = {
  [`POST ${R}/special-hours`]: [
    '// A day about two months ahead (at most a year is allowed).',
    "pm.collectionVariables.set('specialDate', new Date(Date.now() + 60 * 86400000).toISOString().slice(0, 10));",
  ],
  [`POST ${O}/preview`]: OFFER_DAYS,
  [`POST ${O}`]: OFFER_DAYS,
  'POST /api/v1/auth/admin/totp/verify': [
    '// Without a challenge (see "Sign in as admin, step 1") this shows the refusal.',
    "if (!pm.collectionVariables.get('challengeToken')) pm.variables.set('challengeToken', 'run-sign-in-as-admin-step-1-first');",
    ...TOTP_PRE,
  ],
  [`PUT ${M}/categories/order`]: reverseInto('categoryIds', 'categoryOrder'),
  [`PUT ${M}/categories/{categoryId}/items/order`]: reverseInto('itemIds', 'itemOrder'),
  // F29: the export wants a fresh code (step-up), never the one used to sign in.
  'GET /api/v1/admin/exports/dac7': TOTP_PRE,
  // A new key per attempt; "Repeat the same request" below reuses it (stored response).
  'POST /api/v1/checkouts': [
    "pm.collectionVariables.set('idempotencyKey', 'pm-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10));",
  ],
  // F24: a new sandbox transaction on the demo terminal, signed like the vendor would sign it.
  'POST /api/v1/webhooks/pos/{provider}': [
    'const body = JSON.stringify({ transactions: [{',
    "  id: 'pm-' + Date.now(), terminalId: 'TID-DEMO-0001', amountOre: 12345, method: 'card',",
    "  status: 'approved', occurredAt: new Date().toISOString(), maskedPan: '•••• 1881',",
    '}] });',
    "pm.collectionVariables.set('webhookBody', body);",
    'const t = Math.floor(Date.now() / 1000);',
    "const sig = CryptoJS.HmacSHA256(t + '.' + body, pm.variables.get('posSandboxSecret')).toString();",
    "pm.request.headers.upsert({ key: 'x-terminal-signature', value: 't=' + t + ',v1=' + sig });",
  ],
  // F25: the sandbox provider reports the online checkout's page as paid, signed like a PSP.
  'POST /api/v1/webhooks/payments/{provider}': [
    'const body = JSON.stringify({',
    "  id: 'evt-pm-' + Date.now(), type: 'session.completed', occurredAt: new Date().toISOString(),",
    "  data: { sessionId: pm.collectionVariables.get('paymentSessionId') },",
    '});',
    "pm.collectionVariables.set('paymentWebhookBody', body);",
    'const t = Math.floor(Date.now() / 1000);',
    "const sig = CryptoJS.HmacSHA256(t + '.' + body, pm.variables.get('paymentsSandboxSecret')).toString();",
    "pm.request.headers.upsert({ key: 'x-payment-signature', value: 't=' + t + ',v1=' + sig });",
  ],
};

/** Extra request headers per endpoint. */
const NATIVE = { key: 'x-rdk-client', value: 'native' };
const BEARER = { key: 'Authorization', value: 'Bearer {{mobileAccessToken}}' };
const HEADERS: Record<string, { key: string; value: string }[]> = {
  'GET /api/v1/checkouts/recover': [{ key: 'Idempotency-Key', value: '{{idempotencyKey}}' }],
  'POST /api/v1/mobile/auth/login': [NATIVE],
  'POST /api/v1/mobile/auth/refresh': [NATIVE],
  'POST /api/v1/mobile/auth/otp/verify': [NATIVE],
  'POST /api/v1/mobile/auth/google/exchange': [NATIVE],
  'POST /api/v1/mobile/auth/logout': [NATIVE],
  'PUT /api/v1/me/native-device': [NATIVE, BEARER],
  'DELETE /api/v1/me/native-device': [NATIVE, BEARER],
  'POST /api/v1/checkouts': [{ key: 'Idempotency-Key', value: '{{idempotencyKey}}' }],
  'GET /api/v1/admin/exports/dac7': [{ key: 'x-totp-code', value: '{{totpCode}}' }],
};

/** Extra notes shown in Postman's request docs. */
const NOTES: Record<string, string> = {
  'POST /api/v1/admin/merchants/{id}/suspend':
    'Uses the company that applied in folder 3, not Demo Restaurant: a suspension pauses every restaurant of the company, and after "reinstate" the owner has to resume each one.',
  'GET /api/v1/checkouts/recover':
    'After a lost response: the same `Idempotency-Key` as the checkout finds the order that was placed.',
  'POST /api/v1/orders/{orderId}/complaints':
    'One open report per order, so a second send answers 409. Support sees it under "Complaints" (folder 8).',
  'GET /api/v1/orders/{orderId}/tracking':
    'Only while the driver is on the way (`out_for_delivery`), for the customer of the order; otherwise 404. Needs `DELIVERY_GPS_ENABLED=true` in production.',
  'POST /api/v1/mobile/auth/login':
    'The app sends `x-rdk-client: native` and gets the tokens in the body instead of cookies (cookies are off for this folder: mixing both answers 403). Saves `mobileAccessToken` and `mobileRefreshToken`.',
  'POST /api/v1/mobile/auth/refresh':
    'A refresh token works once: the response has the next one (saved automatically).',
  'POST /api/v1/mobile/auth/google/exchange':
    'The one-time code comes from the Google sign-in page inside the app, so the example code is refused.',
  'PUT /api/v1/me/native-device':
    'A made-up Expo token; the next request removes it again. Needs `EXPO_PUSH_ENABLED=true` in production.',
  'POST /api/v1/auth/admin-invite/enrol':
    'Send "Invite an admin by email" (folder 8), open the email in Mailpit (http://localhost:8025) and paste the token from its link. With the placeholder it answers 400.',
  'POST /api/v1/auth/admin-invite/accept':
    'After "enrol": the same token, a code from the authenticator app and a password. With the placeholder it answers 400.',
  'POST /api/v1/auth/admin/totp/verify':
    'Run "Sign in as admin, step 1" first. Without a challenge (or with `DEV_SKIP_ADMIN_TOTP=true`, where step 1 already signs in) it is refused.',
  'GET /api/v1/auth/google/start':
    'Postman shows the 302 instead of following it. To sign in with Google, open the URL in a browser (or use the button on /login). With `GOOGLE_SIGNIN_PROVIDER=none` (the default) it redirects to `/login?error=google_unavailable`.',
  'GET /api/v1/auth/google/callback':
    'Google calls this, not you: without the `rdk_oauth` cookie from start it redirects to `/login?error=google_failed` (or `google_unavailable` when off).',
  'POST /api/v1/webhooks/payments/{provider}':
    'Needs `PAYMENTS_SANDBOX_WEBHOOK_SECRET` in the API’s .env (see .env.example), equal to the collection variable `paymentsSandboxSecret`; without it there is no payment provider and this answers 404 (and online checkout 409). The pre-request script reports the page of the online checkout above (`paymentSessionId`) as paid: the order is released to the pizzeria.',
  'GET /api/v1/checkouts/{checkoutId}/payment-status':
    'What the web app asks after the redirect back from the payment page (`onlineCheckoutId`). `awaiting_payment` until the provider’s signed webhook arrives.',
  'POST /api/v1/admin/orders/{orderId}/refunds':
    'Refunds 10 kr of the online order paid in "2e" (`onlineOrderId`) through the sandbox provider. Cash orders answer 409 `PAYMENT_NOT_ONLINE`.',
  [`GET ${R}/payment-account`]:
    'The seed connected the Demo Pizzeria to the sandbox provider with charges enabled; `available` also needs the provider (`PAYMENTS_SANDBOX_WEBHOOK_SECRET`) and the platform setting `payments.online_enabled` (seeded on).',
  [`POST ${R}/payment-account/onboarding-link`]:
    'The provider’s hosted onboarding page (the sandbox URL goes nowhere). Without a provider configured: 409 `ONLINE_PAYMENT_UNAVAILABLE`.',
  'POST /api/v1/webhooks/pos/{provider}':
    'Needs `POS_SANDBOX_WEBHOOK_SECRET` in the API’s .env (see .env.example), equal to the collection variable `posSandboxSecret`; without it the sandbox adapter is off and this answers 404. The pre-request script builds a new transaction on the demo terminal and signs it.',
  'POST /api/v1/merchant/pos-devices/{posDeviceId}/connect':
    'Connects the verified demo terminal (`posDeviceId`, saved by the terminal list) to the sandbox vendor. Without `POS_SANDBOX_WEBHOOK_SECRET` in the API’s .env this answers 409 `POS_PROVIDER_UNSUPPORTED` (no vendor integration yet).',
  [`GET ${R}/terminal-transactions`]:
    'The seed has one open card payment of 75 kr, 25 minutes after a terminal-paid order (too far apart to match automatically). Saves it as `terminalTxId` and its first suggestion as `terminalOrderId`. `matched=false` is the manual queue.',
  [`POST ${R}/terminal-transactions/{txId}/unmatch`]:
    'Undoes the match above; the transaction stays in the queue and is not matched automatically again.',
  'POST /api/v1/orders/{orderId}/review':
    'Reviews the demo customer’s completed order from the seed (`reviewOrderId`, saved by "My orders"). A second run answers 409 `REVIEW_EXISTS` until the demo data is reset. A comment with a phone number, email, link or swear word waits for an admin (`status: pending`).',
  'POST /api/v1/reviews/{id}/report':
    'Reports one of the seeded reviews (`publicReviewId`). Once per person: a second run answers 409 `ALREADY_REPORTED` until the demo data is reset. The admin folder lists it under `status=reported`.',
  'POST /api/v1/orders/{orderId}/reorder':
    'Copies the lines of the seeded order into the cart with today’s prices. Lines that can no longer be ordered are listed in `reorder.skipped`; the rest are added.',
  [`POST ${R}/reviews/{reviewId}/reply`]:
    'One public reply per review (sending again replaces it). Owners and managers only; the restaurant can never change, hide or delete a review.',
  'DELETE /api/v1/me':
    'Deletes the signed-in account for real when the password is right. The example sends a placeholder, so the demo answers 403 REAUTH_FAILED and the demo customer stays.',
  'GET /api/v1/me/exports/{id}/download':
    'Ready once the worker has made the file (run `npm run worker`); until then 409 EXPORT_NOT_READY.',
  [`GET ${R}/kitchen/queue`]:
    'Real-time: join the socket room `kitchen:{{restaurantId}}` and refetch this queue on every (re)connect. A kitchen screen login (paired device, see "4c") can use only the kitchen routes, the menu and its restaurant.',
  [`POST ${R}/kitchen/orders/{orderId}/acknowledge`]:
    'For tickets cancelled after acceptance. Here it answers 409 `KITCHEN_NOT_CANCELLED`: this order was not cancelled.',
  'POST /api/v1/me/push-subscriptions':
    'In the app the body is `PushSubscription.toJSON()` from the browser. This demo endpoint does not exist, so a real send would remove it (404/410 → deleted).',
  'GET /api/v1/me/notifications':
    'The bell list. Messages are made by the worker (`npm run dev:worker`) from order events; place and accept an order to see some.',
  [`POST ${NT}/test`]:
    "Sends the current text with sample values to the admin's own verified email (Mailpit: http://localhost:8025).",
  [`PUT ${NT}`]:
    'Template variables are written `{{orderNumber}}` etc. Postman replaces `{{…}}` in a body with its own variables, so save texts with variables from the docs UI (or another HTTP client); this example has none.',
  [`DELETE ${NT}`]: 'Back to the built-in text (also ends the folder clean).',
  'GET /api/v1/admin/outbox':
    'Super admin only. Dead events (10 failed publishes) by default; `status=pending` shows the backlog (everything waits there while the worker is not running). Saves the first id as `outboxEventId`.',
  'POST /api/v1/admin/outbox/{id}/replay':
    'Puts a dead event back in line (attempts 0), with a reason (audited). The demo has no dead events, so this answers 409 `OUTBOX_NOT_DEAD` (or 404 for an id that is gone).',
  'GET /api/v1/admin/exports/dac7':
    'Super admin only. The DAC7 working file for last year (contains bank details: **Send and Download**, keep it out of e-mail). The pre-request script puts a fresh authenticator code in `x-totp-code` (it may wait up to 30 s: a code is accepted once). The current year answers 422 unless you enable `override=true` and `reason`.',
  [`GET ${R}/reports/orders.csv`]:
    'Every order in the range as a CSV file (Danish Excel format, customer names but no phones). In Postman use **Send and Download**; `lang=en` for English headers.',
  [`GET ${R}/reports/statements/{period}.pdf`]:
    'The statement as PDF: use **Send and Download** (or the preview). The demo restaurants joined three months ago, so the months show zero sales unless you place orders and wait for the month to close.',
  [`GET ${R}/reports/summary`]:
    'Default: the last 7 business days (04:00–04:00 Copenhagen time). Enable `from`/`to` and `groupBy=week|month` for longer views (at most 366 days).',
  [`GET ${R}/payments/export`]:
    'A CSV download for the accountant (Danish Excel format). In Postman use **Send and Download** to save the file; `lang=en` for English headers.',
  [`POST ${R}/orders/{orderId}/mark-paid`]:
    'For pickup orders at the counter. In the collection run the demo order was already paid on delivery, so this shows the expected 409 `PAYMENT_STATE_CONFLICT`.',
  [`PUT ${M}/categories/order`]:
    'Send **all** category ids in the new order (otherwise `ORDER_MISMATCH`). The pre-request script fills `{{categoryOrder}}` with the current order reversed.',
  [`PUT ${M}/categories/{categoryId}/items/order`]:
    'Send **all** item ids of the category in the new order.',
  [`POST ${M}/import`]:
    'CSV (`Content-Type: text/csv`) or JSON. `dryRun=true` shows the diff only; set it to `false` to apply. `mode=replace` removes SKUs missing from the file.',
  'POST /api/v1/merchant/applications':
    'Sign in as the **customer** first (an account without a merchant). Uses the unclaimed demo terminal; approve it in Admin.',
  'POST /api/v1/auth/otp/verify':
    'In development the SMS code is printed in the API log; with `DEV_SKIP_PHONE_OTP=true` any 6 digits work. `guest_checkout` lets a guest order without an account.',
  'POST /api/v1/auth/verify-email/code':
    'Register a new account, then type the 6-digit code from the email in Mailpit (http://localhost:8025). The demo customer is already verified, so here it answers 400 `OTP_EXPIRED`.',
  'POST /api/v1/auth/verify-email/resend':
    'Always 202. Only an unverified account gets a new email (link and code) in Mailpit; the demo customer is verified, so nothing is sent.',
  [`POST ${R}/orders/{orderId}/reject`]:
    'Here it answers 409 `ORDER_TRANSITION_NOT_ALLOWED`: the order was accepted above. Reject a new order (place one in "2d · Checkout") to see it work.',
  [`GET ${R}/orders`]:
    'Real-time: connect a Socket.IO client to `{{baseUrl}}/rt` (path `/socket.io`, cookies or `auth.token`), emit `join` with `{ room: "restaurant:{{restaurantId}}" }`, refetch this list on every (re)connect.',
  'POST /api/v1/merchant/staff/invites':
    'The worker sends the link: the email lands in Mailpit (http://localhost:8025), an SMS is printed in the worker log. Open it in the web app, or paste the token into "Accept a staff invitation".',
  'POST /api/v1/auth/staff/accept-invite':
    'Paste the token from the invite email (Mailpit). With the placeholder it answers 400 `TOKEN_INVALID`. A new account needs firstName and password (and email for a phone invite); an existing account must be signed in.',
  'POST /api/v1/auth/device/pair':
    'Runs with cookies off (Settings → "Disable cookie jar" for this request), like a separate tablet: the owner stays signed in. On a real tablet the response sets the 90-day device session cookies.',
  'POST /api/v1/merchant/staff/{membershipId}/deactivate':
    'Uses the demo driver (saved from the staff list). Their sessions end now; "Reactivate" right after gives the access back.',
  'POST /api/v1/checkouts':
    'The demo customer has a verified phone. COD limit (D10): at most 2 unfinished unpaid checkouts per phone, else `COD_LIMIT_REACHED`. Finish or cancel the open orders first.',
  [`POST ${Z}`]:
    'Radius zones: `{ "kind": "radius", "radiusM": 3000, ... }` around the restaurant pin. Polygons: GeoJSON `[lng, lat]`, e.g. drawn on geojson.io. Overlaps: the lowest `priority` wins.',
  [`POST ${Z}/test-point`]:
    'Which zone applies to an address. Inactive zones are listed in `covering` but never match.',
  [`POST ${R}/uploads/presign`]:
    'Returns a signed upload: PUT the file (body: binary) to `upload.url` with the headers in `upload.headers` and no Authorization (needs MinIO running), then call Complete.',
};

const IDS: Record<string, string> = {
  restaurantId: 'restaurantId',
  slug: 'slug',
  cvr: 'cvr',
};

function pathVar(path: string, name: string): string {
  if (name === 'addressId') return 'savedAddressId';
  if (name === 'membershipId') return 'staffMembershipId';
  if (name === 'token') return 'groupToken';
  if (name === 'photoId') return 'complaintPhotoId';
  if (name === 'lineId' && path.includes('/group-orders/')) return 'groupLineId';
  if (name === 'lineId') return 'cartLineId';
  if (name === 'restaurantId' && path.startsWith('/api/v1/cart/')) return 'cartRestaurantId';
  if (name === 'itemId' && path.includes('/kitchen/')) return 'kitchenItemId';
  if (name === 'period') return 'statementPeriod';
  // F21 back office (`key` and `code` are taken by the template and postcode requests).
  if (name === 'key' && path.includes('/admin/settings/')) return 'settingKey';
  if (name === 'code' && path.includes('/admin/cuisines/')) return 'cuisineCode';
  if (name === 'slot') return 'platformImageSlot';
  if (name === 'userId' && path.includes('/admin/admin-users/')) return 'adminUserId';
  if (name === 'orderId' && path === '/api/v1/orders/{orderId}/complaints')
    return 'deliveryOrderId';
  if (name === 'orderId' && path.endsWith('/tracking')) return 'deliveryOrderId';
  // F23
  if (name === 'orderId' && /\/(review|reorder)$/.test(path)) return 'reviewOrderId';
  if (name === 'txId') return 'terminalTxId';
  // F25: the online checkout placed in "2e".
  if (name === 'checkoutId' && path.endsWith('/payment-status')) return 'onlineCheckoutId';
  if (name === 'orderId' && path.startsWith('/api/v1/admin/orders/')) return 'onlineOrderId';
  if (name === 'provider' && path.includes('/webhooks/')) return 'posProvider';
  if (name === 'id' && path.endsWith('/report')) return 'publicReviewId';
  if (name === 'id' && path.includes('/admin/outbox/')) return 'outboxEventId';
  if (name === 'id' && path.includes('/reviews/')) return 'reviewId';
  if (name !== 'id') return IDS[name] ?? name;
  if (path.includes('/merchant-applications/')) return 'applicationId';
  if (path.includes('/push-subscriptions/')) return 'pushSubscriptionId';
  if (path.includes('/me/exports/')) return 'exportId';
  if (path.includes('/pos-devices/')) return 'posDeviceId';
  if (path.includes('/admin/checkouts/')) return 'checkoutId';
  if (path.includes('/admin/customers/')) return 'adminCustomerId';
  if (path.includes('/admin/complaints/')) return 'complaintId';
  if (path.includes('/admin/banners/')) return 'bannerId';
  if (path.includes('/admin/service-areas/')) return 'serviceAreaId';
  if (path.includes('/admin/support-sessions/')) return 'supportSessionId';
  if (path.includes('/admin/admin-invites/')) return 'adminInviteId';
  if (/\/merchants\/\{id\}\/(suspend|reinstate)$/.test(path)) return 'applicantMerchantId';
  if (path.includes('/merchants/')) return 'merchantId';
  if (path.includes('/restaurants/')) return 'restaurantId';
  return 'id';
}

/** A minimal valid-looking example from a JSON schema (required properties only). */
function example(schema: Schema | undefined, key = ''): unknown {
  if (!schema) return null;
  if (schema.example !== undefined) return schema.example;
  if (schema.default !== undefined) return schema.default;
  const variants = schema.anyOf ?? schema.oneOf;
  if (variants) return example(variants.find((s) => s.type !== 'null') ?? variants[0], key);
  if (schema.allOf) return Object.assign({}, ...schema.allOf.map((s) => example(s, key) as Json));
  if (schema.enum) return schema.enum[0];
  const type = Array.isArray(schema.type) ? schema.type.find((t) => t !== 'null') : schema.type;
  switch (type) {
    case 'object': {
      const out: Json = {};
      for (const [k, v] of Object.entries(schema.properties ?? {})) {
        if (schema.required?.includes(k)) out[k] = example(v, k);
      }
      return out;
    }
    case 'array':
      return Array.from({ length: Math.max(1, schema.minItems ?? 1) }, () =>
        example(schema.items, key),
      );
    case 'integer':
    case 'number':
      return schema.minimum && schema.minimum > 0 ? schema.minimum : 1;
    case 'boolean':
      return true;
    case 'string':
      if (schema.format === 'uuid') return `{{${key.replace(/Ids?$/, 'Id') || 'id'}}}`;
      if (schema.format === 'email') return email('customer');
      if (schema.format === 'date-time') return new Date(Date.now() + 3600_000).toISOString();
      if (schema.format === 'date') return '2030-12-24';
      if (schema.pattern?.includes(':[0-5]')) return '11:00';
      if (/reason|note/i.test(key)) return 'Testing from Postman';
      return 'example';
    default:
      return null;
  }
}

// ---------- build ----------

const doc = buildOpenApiDocument() as unknown as {
  paths: Record<string, Record<string, Operation>>;
};

function folderOf(path: string, op: Operation): string {
  const tag = op.tags?.[0] ?? 'Other';
  if (path.startsWith('/api/v1/mobile/') || path === '/api/v1/me/native-device')
    return '1b · Mobile app (tokens, no cookies)';
  if (path.endsWith('/tracking')) return '4d · Delivery (manager + driver)';
  if (path === '/api/v1/admin/metrics/worker') return '8 · Admin (sign in as admin)';
  // Reports first (`/reports/drivers` is not the delivery folder).
  if (path.includes('/reports/') || path === '/api/v1/merchant/overview')
    return '4e · Merchant · Payments, cash & reports';
  // F25: support's refund of an online order (not the restaurant's refund endpoint).
  if (path === '/api/v1/admin/orders/{orderId}/refunds') return '8 · Admin (sign in as admin)';
  if (
    path.startsWith('/api/v1/delivery/') ||
    /\/drivers$|\/orders\/\{orderId\}\/(assign|unassign|delivery-retry|delivery-close)$/.test(path)
  )
    return '4d · Delivery (manager + driver)';
  if (
    /\/orders\/\{orderId\}\/(mark-paid|refunds)$|\/shifts(\/|$)|\/payments\/(summary|export)$/.test(
      path,
    )
  )
    return '4e · Merchant · Payments, cash & reports';
  if (path.includes('/kitchen/')) return '4f · Kitchen display (KDS)';
  if (/\/staff|\/devices|\/device\//.test(path)) return '4c · Merchant · Staff';
  // F23: reviews, favourites and "order again" share the customer session of the notifications folder.
  // F25: the customer pays an online order (signed sandbox webhook) in the customer's session.
  if (path.startsWith('/api/v1/webhooks/payments/') || path.endsWith('/payment-status'))
    return '2e · Notifications, reviews & favourites (customer)';
  // F24: the vendor webhook next to the matching queue it fills.
  if (path.startsWith('/api/v1/webhooks/') || path.includes('/terminal-transactions'))
    return '4e · Merchant · Payments, cash & reports';
  if (tag === 'Notifications' || tag === 'Reviews' || path.endsWith('/reorder'))
    return '2e · Notifications, reviews & favourites (customer)';
  if (tag === 'Health' || tag === 'Public') return '2 · Public';
  if (tag === 'Addresses') return '2b · Addresses (customer)';
  if (tag === 'Cart' || tag === 'Group orders') return '2c · Cart (customer)';
  if (tag === 'Checkout') return '2d · Checkout (customer)';
  if (tag === 'Auth' || tag === 'Me') return '1 · Auth';
  if (tag === 'Admin') return '8 · Admin (sign in as admin)';
  if (path.includes('/menu')) return '7 · Merchant · Menu';
  // F27, F42: coupons and offers ride in the zones folder, so they need no sign-in of their own.
  if (path.includes('/delivery-zones') || path.includes('/coupons') || path.includes('/offers'))
    return '7b · Merchant · Delivery zones & coupons';
  if (path.includes('/orders')) return '4b · Merchant · Orders';
  if (path.includes('/uploads')) return '6 · Merchant · Uploads';
  if (path.includes('-hours')) return '5 · Merchant · Opening hours';
  if (path.startsWith('/api/v1/merchant/restaurants/')) return '4 · Merchant · Restaurant';
  return '3 · Merchant · Onboarding & account';
}

/** Postman's per-request options used here. */
interface PostmanProtocol {
  followRedirects?: boolean;
  disableCookies?: boolean;
}

function request(method: string, path: string, op: Operation) {
  const key = `${method} ${path}`;
  const segments = path
    .split('/')
    .filter(Boolean)
    // `{period}.pdf` too: every `{name}` in a segment becomes a variable.
    .map((s) => s.replace(/\{(\w+)\}/g, (_, name: string) => `{{${pathVar(path, name)}}}`));
  const query = (op.parameters ?? [])
    .filter((p) => p.in === 'query')
    .map((p) => {
      const guess = QUERY_EXAMPLES[`${method} ${path} ${p.name}`] ?? example(p.schema, p.name);
      // An optional id filter without a saved variable (e.g. `actor`): show what it looks like.
      const name = /^\{\{(\w+)\}\}$/.exec(String(guess))?.[1];
      const value = name && !(name in variables) ? '01a2b1ab-ef0b-7100-a487-2e9d33818bd1' : guess;
      return {
        key: p.name,
        value: p.name === 'dryRun' ? 'true' : String(value ?? ''),
        disabled: !p.required && p.name !== 'dryRun',
        description: p.required ? 'required' : 'optional',
      };
    });
  const content = op.requestBody?.content ?? {};
  const header: { key: string; value: string }[] = [...(HEADERS[key] ?? [])];
  // F39: the person's own key, from "Join with a name".
  if (path.startsWith('/api/v1/group-orders/') && !path.endsWith('/join'))
    header.push({ key: 'X-Group-Key', value: '{{groupKey}}' });
  let body: Json | undefined;
  const given = BODIES[key];
  if (typeof given === 'string' || (!content['application/json'] && content['text/csv'])) {
    header.push({ key: 'Content-Type', value: 'text/csv' });
    body = {
      mode: 'raw',
      raw: typeof given === 'string' ? given : '',
      options: { raw: { language: 'text' } },
    };
  } else if (content['application/json']) {
    const value = given ?? example(content['application/json'].schema);
    const raw = (value as { __raw?: string } | null)?.__raw;
    body = {
      mode: 'raw',
      raw: raw ?? JSON.stringify(value, null, 2),
      options: { raw: { language: 'json' } },
    };
  }
  const perms = op['x-permissions'];
  const description = [
    op.description ?? op.summary ?? '',
    perms?.length ? `**Permissions:** \`${perms.join('`, `')}\`` : '',
    NOTES[key] ?? '',
  ]
    .filter(Boolean)
    .join('\n\n');
  const test = saveIds(method, path);
  const event = [
    ...(PRE[key]
      ? [{ listen: 'prerequest', script: { type: 'text/javascript', exec: PRE[key] } }]
      : []),
    ...(test.length ? [{ listen: 'test', script: { type: 'text/javascript', exec: test } }] : []),
  ];
  // Browser endpoints that answer with a redirect: show the 302 instead of following it.
  const noCookies =
    path.startsWith('/api/v1/mobile/') || path === '/api/v1/me/native-device'
      ? { protocolProfileBehavior: { disableCookies: true } as PostmanProtocol }
      : {};
  const redirectOnly = Object.keys(op.responses ?? {}).every((c) => /^3/.test(c));
  return {
    name: op.summary ?? key,
    ...(event.length ? { event } : {}),
    ...(redirectOnly
      ? { protocolProfileBehavior: { followRedirects: false } as PostmanProtocol }
      : noCookies),
    request: {
      method,
      header,
      ...(body ? { body } : {}),
      url: {
        raw: `{{baseUrl}}/${segments.join('/')}${
          query.length
            ? `?${query
                .filter((q) => !q.disabled)
                .map((q) => `${q.key}=${q.value}`)
                .join('&')}`
            : ''
        }`,
        host: ['{{baseUrl}}'],
        path: segments,
        ...(query.length ? { query } : {}),
      },
      description,
    },
  };
}

const loginRequest = (label: string, emailVar: string) => ({
  // The sign-in page (portal): customers on /login, staff on /merchant/login.
  name: `Sign in as ${label}`,
  event: [{ listen: 'test', script: { type: 'text/javascript', exec: loginTest(label) } }],
  request: {
    method: 'POST',
    header: [],
    body: {
      mode: 'raw',
      raw: JSON.stringify(
        {
          email: `{{${emailVar}}}`,
          password: '{{password}}',
          portal: label === 'customer' ? 'customer' : 'merchant',
        },
        null,
        2,
      ),
      options: { raw: { language: 'json' } },
    },
    url: {
      raw: '{{baseUrl}}/api/v1/auth/login',
      host: ['{{baseUrl}}'],
      path: ['api', 'v1', 'auth', 'login'],
    },
    description: `Signs in as the demo ${label} (cookie session; Postman keeps the cookies). Signing in as someone else replaces the session.`,
  },
});

/** The sign-in at the start of a folder: skipped while that account is still signed in. */
const signIn = (label: string, emailVar: string) => {
  const login = loginRequest(label, emailVar);
  return {
    ...login,
    name: `Sign in as ${label} (skipped if already signed in)`,
    event: [
      {
        listen: 'prerequest',
        script: {
          type: 'text/javascript',
          exec: SKIP_IF_SIGNED_IN(emailVar, label === 'customer' ? [] : ['restaurantId']),
        },
      },
      ...login.event,
    ],
  };
};

/** One-step admin sign-in: works only with DEV_SKIP_ADMIN_TOTP=true (local development). */
const devAdminLogin = (label: string, emailVar: string) => ({
  name: `Sign in as ${label} (dev, no TOTP)`,
  event: [
    {
      listen: 'test',
      script: {
        type: 'text/javascript',
        exec: [
          "pm.test('admin session (needs DEV_SKIP_ADMIN_TOTP=true)', () => { pm.response.to.have.status(200); pm.expect(pm.response.json().admin).to.be.an('object'); });",
          `console.log('Signed in as ${label}', pm.response.json().user && pm.response.json().user.email);`,
        ],
      },
    },
  ],
  request: {
    method: 'POST',
    header: [],
    body: {
      mode: 'raw',
      raw: JSON.stringify(
        { email: `{{${emailVar}}}`, password: '{{password}}', portal: 'admin' },
        null,
        2,
      ),
      options: { raw: { language: 'json' } },
    },
    url: {
      raw: '{{baseUrl}}/api/v1/auth/login',
      host: ['{{baseUrl}}'],
      path: ['api', 'v1', 'auth', 'login'],
    },
    description: `Signs in as the demo ${label} in one step. Needs \`DEV_SKIP_ADMIN_TOTP=true\` in the backend \`.env\` (local development only, refused in production); without it the API answers with a TOTP challenge — use "Sign in as admin — step 1/2" instead.`,
  },
});

const startHere = {
  name: '0 · Start here (sign in)',
  description:
    'Run `npm run db:seed:dev` once, start the API, then pick a sign-in. Merchant requests use the restaurant saved by the sign-in (`restaurantId` = Demo Pizzeria, `burgerRestaurantId` = Demo Burger).',
  item: [
    loginRequest('owner', 'ownerEmail'),
    {
      name: 'Open Demo Pizzeria around the clock (once, as owner)',
      request: {
        method: 'PUT',
        header: [],
        body: {
          mode: 'raw',
          raw: JSON.stringify({ intervals: ALWAYS_OPEN }, null, 2),
          options: { raw: { language: 'json' } },
        },
        url: {
          raw: '{{baseUrl}}/api/v1/merchant/restaurants/{{restaurantId}}/opening-hours',
          host: ['{{baseUrl}}'],
          path: ['api', 'v1', 'merchant', 'restaurants', '{{restaurantId}}', 'opening-hours'],
        },
        description:
          'Right after "Sign in as owner". A closed restaurant refuses orders (`RESTAURANT_CLOSED`), so this keeps the demo open day and night. The weekly hours can be changed back in folder 5.',
      },
    },
    loginRequest('manager', 'managerEmail'),
    loginRequest('cashier', 'cashierEmail'),
    loginRequest('kitchen', 'kitchenEmail'),
    loginRequest('driver', 'driverEmail'),
    loginRequest('customer', 'customerEmail'),
    devAdminLogin('super admin', 'superAdminEmail'),
    devAdminLogin('support admin', 'supportAdminEmail'),
    devAdminLogin('sales admin', 'salesAdminEmail'),
    {
      name: 'Sign in as admin — step 1 (password)',
      event: [
        {
          listen: 'test',
          script: {
            type: 'text/javascript',
            exec: [
              "pm.test('signed in or TOTP challenge', () => pm.response.to.have.status(200));",
              'const b = pm.response.json();',
              '// With DEV_SKIP_ADMIN_TOTP=true (local only) the session starts here and step 2 is skipped.',
              "pm.collectionVariables.set('challengeToken', b.challenge === 'totp' ? b.challengeToken : '');",
              "if (b.admin) console.log('Admin session without TOTP (DEV_SKIP_ADMIN_TOTP)', b.user && b.user.email);",
            ],
          },
        },
      ],
      request: {
        method: 'POST',
        header: [],
        body: {
          mode: 'raw',
          raw: JSON.stringify(
            { email: '{{adminEmail}}', password: '{{password}}', portal: 'admin' },
            null,
            2,
          ),
          options: { raw: { language: 'json' } },
        },
        url: {
          raw: '{{baseUrl}}/api/v1/auth/login',
          host: ['{{baseUrl}}'],
          path: ['api', 'v1', 'auth', 'login'],
        },
        description:
          'Admins need a second step (TOTP), run step 2 right after this. With `DEV_SKIP_ADMIN_TOTP=true` in the backend `.env` (local development only) this request already signs in and step 2 skips itself.',
      },
    },
    {
      name: 'Sign in as admin — step 2 (TOTP, computed automatically)',
      event: [
        {
          listen: 'prerequest',
          script: {
            type: 'text/javascript',
            exec: [
              "if (!pm.collectionVariables.get('challengeToken')) {",
              "  console.log('No TOTP challenge (DEV_SKIP_ADMIN_TOTP): already signed in, skipping step 2');",
              '  pm.execution.skipRequest();',
              '} else {',
              ...TOTP_PRE.map((l) => `  ${l}`),
              '}',
            ],
          },
        },
        {
          listen: 'test',
          script: {
            type: 'text/javascript',
            exec: [
              "pm.test('admin session', () => pm.response.to.have.status(200));",
              "if (pm.response.code === 200) pm.collectionVariables.set('challengeToken', '');",
            ],
          },
        },
      ],
      request: {
        method: 'POST',
        header: [],
        body: {
          mode: 'raw',
          raw: JSON.stringify(
            { challengeToken: '{{challengeToken}}', code: '{{totpCode}}' },
            null,
            2,
          ),
          options: { raw: { language: 'json' } },
        },
        url: {
          raw: '{{baseUrl}}/api/v1/auth/admin/totp/verify',
          host: ['{{baseUrl}}'],
          path: ['api', 'v1', 'auth', 'admin', 'totp', 'verify'],
        },
        description:
          'The code comes from the demo TOTP secret. A code works once: if you sign in twice within 30 seconds, wait for the next code.',
      },
    },
    {
      name: 'Who am I (session)',
      request: {
        method: 'GET',
        header: [],
        url: {
          raw: '{{baseUrl}}/api/v1/me/session',
          host: ['{{baseUrl}}'],
          path: ['api', 'v1', 'me', 'session'],
        },
      },
    },
  ],
};

type Item =
  | ReturnType<typeof request>
  | ReturnType<typeof loginRequest>
  | (typeof startHere.item)[number]
  // Hand-written steps.
  | {
      name: string;
      event?: { listen: string; script: { type: string; exec: string[] } }[];
      request: { method: string; header: never[]; body?: object; url: object };
    };
const entries = new Map<string, { key: string; item: Item }[]>();
for (const [path, ops] of Object.entries(doc.paths)) {
  for (const [m, op] of Object.entries(ops)) {
    const method = m.toUpperCase();
    const folder = folderOf(path, op);
    if (!entries.has(folder)) entries.set(folder, []);
    entries.get(folder)!.push({ key: `${method} ${path}`, item: request(method, path, op) });
  }
}

/** Menu requests in a working order: build, edit, reorder, import, then delete children first. */
const MENU_ORDER = [
  `GET ${M}`,
  `POST ${M}/categories`,
  `PATCH ${M}/categories/{categoryId}`,
  `POST ${M}/modifier-groups`,
  `PATCH ${M}/modifier-groups/{groupId}`,
  `POST ${M}/modifier-groups/{groupId}/options`,
  `PATCH ${M}/modifier-groups/{groupId}/options/{optionId}`,
  `PATCH ${M}/modifier-options/{optionId}/availability`,
  `POST ${M}/items`,
  `PATCH ${M}/items/{itemId}`,
  // F28: while the new item has no required options (a combo part has none).
  `GET ${M}/combos`,
  `POST ${M}/combos`,
  `GET ${M}/combos/{comboId}`,
  `PATCH ${M}/combos/{comboId}`,
  `POST ${M}/combos/{comboId}/availability`,
  `DELETE ${M}/combos/{comboId}`,
  `PUT ${M}/items/{itemId}/modifier-groups`,
  `PUT ${M}/items/{itemId}/allergens`,
  `PATCH ${M}/items/{itemId}/availability`,
  `POST ${M}/items/{itemId}/variants`,
  `PATCH ${M}/items/{itemId}/variants/{variantId}`,
  `PUT ${M}/categories/order`,
  `PUT ${M}/categories/{categoryId}/items/order`,
  `POST ${M}/import`,
  `DELETE ${M}/modifier-groups/{groupId}/options/{optionId}`,
  `DELETE ${M}/items/{itemId}/variants/{variantId}`,
  `DELETE ${M}/items/{itemId}`,
  `DELETE ${M}/modifier-groups/{groupId}`,
  `DELETE ${M}/categories/{categoryId}`,
];
/** Zones: create, test, edit, switch off and on, then delete the one created here. */
const ZONE_ORDER = [
  `GET ${Z}`,
  `POST ${Z}`,
  `POST ${Z}/test-point`,
  `PATCH ${Z}/{zoneId}`,
  `POST ${Z}/{zoneId}/deactivate`,
  `POST ${Z}/{zoneId}/activate`,
  `DELETE ${Z}/{zoneId}`,
];
/** Coupons: list, create, read, edit, switch off and on, then delete the one created here. */
const COUPON_ORDER = [
  `GET ${C}`,
  `POST ${C}`,
  `GET ${C}/{couponId}`,
  `PATCH ${C}/{couponId}`,
  `POST ${C}/{couponId}/deactivate`,
  `POST ${C}/{couponId}/activate`,
  `DELETE ${C}/{couponId}`,
];
/** Timed offers: list, try out, create, read, edit, pause and resume, then delete the one created here. */
const OFFER_ORDER = [
  `GET ${O}`,
  `POST ${O}/preview`,
  `POST ${O}`,
  `GET ${O}/{offerId}`,
  `PATCH ${O}/{offerId}`,
  `POST ${O}/{offerId}/pause`,
  `POST ${O}/{offerId}/resume`,
  `DELETE ${O}/{offerId}`,
];
/** Cart: fill, edit, choose address and mode, slots, merge; removals last. */
const CART_ORDER = [
  'GET /api/v1/cart',
  'POST /api/v1/cart/items',
  'PATCH /api/v1/cart/items/{lineId}',
  'DELETE /api/v1/cart/address',
  'PUT /api/v1/cart/address',
  'PUT /api/v1/cart/restaurants/{restaurantId}/prefs',
  'GET /api/v1/cart/restaurants/{restaurantId}/slots',
  'POST /api/v1/cart/merge',
  'POST /api/v1/cart/restaurants/{restaurantId}/group',
  'GET /api/v1/group-orders/{token}',
  'POST /api/v1/group-orders/{token}/join',
  'POST /api/v1/group-orders/{token}/items',
  'PATCH /api/v1/group-orders/{token}/items/{lineId}',
  'DELETE /api/v1/group-orders/{token}/items/{lineId}',
  'PATCH /api/v1/cart/restaurants/{restaurantId}/group',
  'DELETE /api/v1/cart/restaurants/{restaurantId}/group/participants/{participantId}',
  'DELETE /api/v1/cart/restaurants/{restaurantId}/group',
  'DELETE /api/v1/cart/items/{lineId}',
  'DELETE /api/v1/cart/restaurants/{restaurantId}',
];
/** Checkout: quote, place, the stored replay, then reading it back. */
const CHECKOUT_ORDER = [
  'POST /api/v1/checkouts/quote',
  'POST /api/v1/checkouts',
  'GET /api/v1/checkouts/recover',
  'POST /api/v1/orders/{orderId}/complaints',
  'GET /api/v1/orders/{orderId}/complaints',
  'GET /api/v1/checkouts/{checkoutId}',
  'GET /api/v1/me/orders',
  'POST /api/v1/orders/{orderId}/cancel',
];
/** Merchant orders: list, open, accept, cook, ready; reject last (shows the 409 for a taken order). */
const ORDER_ORDER = [
  `GET ${R}/orders`,
  `GET ${R}/orders/{orderId}`,
  `POST ${R}/orders/{orderId}/accept`,
  `POST ${R}/orders/{orderId}/changes`,
  `GET ${R}/orders/{orderId}/messages`,
  `POST ${R}/orders/{orderId}/messages`,
  `POST ${R}/orders/{orderId}/status`,
  `POST ${R}/orders/{orderId}/reject`,
];
/** Staff: list, invite, resend, accept (needs the mailed token), roles, (de)activate, devices. */
const STAFF_ORDER = [
  `GET ${R}/staff`,
  'POST /api/v1/merchant/staff/invites',
  'POST /api/v1/merchant/staff/invites/{inviteId}/resend',
  'POST /api/v1/auth/staff/accept-invite',
  'PATCH /api/v1/merchant/staff/{membershipId}/roles',
  'POST /api/v1/merchant/staff/{membershipId}/deactivate',
  'POST /api/v1/merchant/staff/{membershipId}/reactivate',
  `POST ${R}/devices`,
  `PATCH ${R}/devices/{deviceId}`,
  `POST ${R}/devices/{deviceId}/pairing-code`,
  'POST /api/v1/auth/device/pair',
  'DELETE /api/v1/merchant/staff/invites/{inviteId}',
  `DELETE ${R}/devices/{deviceId}`,
];
/** Tokens: sign in, rotate, register the phone, then sign out. */
const MOBILE_ORDER = [
  'POST /api/v1/mobile/auth/login',
  'POST /api/v1/mobile/auth/refresh',
  'PUT /api/v1/me/native-device',
  'DELETE /api/v1/me/native-device',
  'POST /api/v1/mobile/auth/otp/verify',
  'POST /api/v1/mobile/auth/google/exchange',
  'POST /api/v1/mobile/auth/logout',
];
/** Admin steps that need another one first: refund, then cancel, the online order of "2e". */
const ADMIN_ORDER = [
  'POST /api/v1/admin/orders/{orderId}/refunds',
  'POST /api/v1/admin/orders/{orderId}/cancel',
  'GET /api/v1/admin/admin-invites',
  'POST /api/v1/admin/admin-invites',
  'POST /api/v1/admin/admin-invites/{id}/resend',
  'POST /api/v1/admin/admin-invites/{id}/revoke',
];
/** Picks an orderable item of Demo Pizzeria (and the options its required groups need). */
const pickCartItem = {
  name: 'Pick an item from the Demo Pizzeria menu',
  event: [
    {
      listen: 'test',
      script: {
        type: 'text/javascript',
        exec: [
          'const b = pm.response.json();',
          'const items = (b.categories || []).flatMap((c) => c.items);',
          'const simple = items.find((i) => (i.modifierGroups || []).every((g) => g.minSelect === 0));',
          'const item = simple || items[0];',
          'if (item) {',
          "  pm.collectionVariables.set('cartItemId', item.id);",
          '  const options = (item.modifierGroups || []).flatMap((g) => g.options.slice(0, g.minSelect).map((o) => o.id));',
          "  pm.collectionVariables.set('cartOptionIds', JSON.stringify(options));",
          '}',
          '// F28: the first combo, with the first parts each slot needs.',
          'const combo = (b.combos || [])[0];',
          'if (combo) {',
          "  pm.collectionVariables.set('cartComboId', combo.id);",
          '  const picks = combo.slots.flatMap((s) => s.allowRepeat ? [{ slotId: s.id, choiceId: s.choices[0].id, qty: s.minSelect }] : s.choices.slice(0, s.minSelect).map((c) => ({ slotId: s.id, choiceId: c.id, qty: 1 })));',
          "  pm.collectionVariables.set('cartComboChoices', JSON.stringify(picks));",
          '}',
        ],
      },
    },
  ],
  request: {
    method: 'GET',
    header: [],
    url: {
      raw: '{{baseUrl}}/api/v1/restaurants/{{slug}}/menu',
      host: ['{{baseUrl}}'],
      path: ['api', 'v1', 'restaurants', '{{slug}}', 'menu'],
    },
    description:
      'Saves `cartItemId` and `cartOptionIds` for "Add an item", and `cartComboId` / `cartComboChoices` for "Add a combo" (F28).',
  },
};
/** Onboarding: a customer applies (approved in the Admin folder) before the owner's requests. */
const APPLICANT = new Set([
  'GET /api/v1/merchant/cvr-lookup/{cvr}',
  'POST /api/v1/merchant/applications',
  'GET /api/v1/merchant/applications/me',
]);

const rank = (key: string) => {
  const menu = MENU_ORDER.indexOf(key);
  if (menu >= 0) return menu;
  const zone = ZONE_ORDER.indexOf(key);
  if (zone >= 0) return zone;
  const coupon = COUPON_ORDER.indexOf(key);
  // F27: coupons share the zones folder (its owner sign-in), after the zones.
  if (coupon >= 0) return ZONE_ORDER.length + coupon;
  const offer = OFFER_ORDER.indexOf(key);
  if (offer >= 0) return ZONE_ORDER.length + COUPON_ORDER.length + offer;
  const cart = CART_ORDER.indexOf(key);
  if (cart >= 0) return cart;
  const checkout = CHECKOUT_ORDER.indexOf(key);
  if (checkout >= 0) return checkout;
  const order = ORDER_ORDER.indexOf(key);
  if (order >= 0) return order;
  const staff = STAFF_ORDER.indexOf(key);
  if (staff >= 0) return staff;
  const mobile = MOBILE_ORDER.indexOf(key);
  if (mobile >= 0) return mobile;
  const admin = ADMIN_ORDER.indexOf(key);
  if (admin >= 0) return 1 + admin;
  // Pause, then resume: the demo restaurant must take orders again afterwards.
  if (key === `POST ${R}/pause`) return 1;
  if (key === `POST ${R}/resume`) return 2;
  if (key.endsWith('/logout-all')) return 999; // signing out ends the folder
  if (key.endsWith('/logout')) return 1000;
  if (key.startsWith('DELETE')) return 500;
  return 0;
};
const [adminStep1, adminStep2] = startHere.item.filter((i) =>
  i.name.startsWith('Sign in as admin'),
);
const folders = new Map<string, Item[]>();
for (const [folder, list] of entries) {
  const sorted = list
    .map((e, i) => ({ ...e, i }))
    .sort((a, b) => rank(a.key) - rank(b.key) || a.i - b.i);
  const pick = (keep: (key: string) => boolean) =>
    sorted.filter((e) => keep(e.key)).map((e) => e.item);
  // Each merchant/admin folder signs in first, so a folder (or the whole collection) runs alone.
  if (folder.startsWith('2b ')) {
    // Lookups are public; the saved-address requests need a signed-in customer.
    folders.set(folder, [
      ...pick((k) => !k.includes('/me/')),
      signIn('customer', 'customerEmail'),
      ...pick((k) => k.includes('/me/')),
    ]);
  } else if (folder.startsWith('2c ')) {
    // A signed-in customer's cart (a guest cart works the same with the rdk_cart cookie).
    // A second line (same item, with a note), so "Remove a line" leaves a group to remove.
    const add = sorted.find((e) => e.key === 'POST /api/v1/cart/items')!.item as ReturnType<
      typeof request
    >;
    const secondLine = {
      ...add,
      name: 'Add a second line (same item with a note)',
      request: {
        ...add.request,
        body: {
          mode: 'raw',
          raw: '{\n  "itemId": "{{cartItemId}}",\n  "optionIds": {{cartOptionIds}},\n  "note": "Ekstra sprød"\n}',
          options: { raw: { language: 'json' } },
        },
      },
    };
    // F28: a combo line (the demo seed's "Pizzamenu"), with the parts picked per slot.
    const comboLine = {
      ...add,
      name: 'Add a combo (the parts picked per slot)',
      request: {
        ...add.request,
        body: {
          mode: 'raw',
          raw: '{\n  "comboId": "{{cartComboId}}",\n  "choices": {{cartComboChoices}}\n}',
          options: { raw: { language: 'json' } },
        },
        description:
          'F28: `choices` = `[{slotId, choiceId, qty}]`; every slot needs `minSelect`…`maxSelect` parts. Price = the combo price + the parts’ supplements.',
      },
    };
    const items = pick(() => true);
    const at = items.indexOf(add) + 1;
    folders.set(folder, [
      signIn('customer', 'customerEmail'),
      pickCartItem,
      ...items.slice(0, at),
      secondLine,
      comboLine,
      ...items.slice(at),
    ]);
  } else if (folder.startsWith('2d ')) {
    // Fill the cart (5 × an item, delivery to the demo address), quote, place, replay, read back.
    const cartRequest = (name: string, method: string, path: string, body: object) => ({
      name,
      event: [{ listen: 'test', script: { type: 'text/javascript', exec: saveIds(method, path) } }],
      request: {
        method,
        header: [],
        body: {
          mode: 'raw',
          raw: JSON.stringify(body, null, 2).replace('"__OPTIONS__"', '{{cartOptionIds}}'),
          options: { raw: { language: 'json' } },
        },
        url: {
          raw: `{{baseUrl}}${path}`,
          host: ['{{baseUrl}}'],
          path: path.split('/').filter(Boolean),
        },
      },
    });
    const placeItem = sorted.find((e) => e.key === 'POST /api/v1/checkouts')!.item as ReturnType<
      typeof request
    >;
    const replay = {
      name: 'Repeat the same request (same Idempotency-Key → the stored 201)',
      event: [
        {
          listen: 'test',
          script: {
            type: 'text/javascript',
            exec: [
              "pm.test('same checkout', () => pm.expect(pm.response.json().id).to.eql(pm.collectionVariables.get('checkoutId')));",
            ],
          },
        },
      ],
      request: {
        ...placeItem.request,
        description:
          'Same key and body as "Place the checkout": nothing new is created; the response carries `Idempotent-Replayed: true`.',
      },
    };
    // A second, pickup order that the customer cancels (the first one goes on to the restaurant).
    const placePickup = {
      ...placeItem,
      name: 'Place a pickup order (to cancel it next)',
      request: {
        ...placeItem.request,
        body: {
          mode: 'raw',
          raw: JSON.stringify(
            {
              groups: [
                {
                  restaurantId: '{{cartRestaurantId}}',
                  fulfilment: 'pickup',
                  paymentMethod: 'pay_at_pickup',
                },
              ],
            },
            null,
            2,
          ),
          options: { raw: { language: 'json' } },
        },
      },
    };
    // F27: the quote shows the welcome coupon's discount (placing uses the same code).
    const quoteItem = sorted.find((e) => e.key === 'POST /api/v1/checkouts/quote')!.item as {
      event?: { listen: string; script: { exec: string[] } }[];
    };
    quoteItem.event
      ?.find((e) => e.listen === 'test')
      ?.script.exec.push(
        'const g0 = pm.response.json().groups[0];',
        "pm.test('welcome coupon applies', () => { pm.expect(g0.coupon.code).to.eql('VELKOMMEN10'); pm.expect(g0.discountOre).to.be.above(0); pm.expect(g0.totalOre).to.eql(g0.itemsSubtotalOre + g0.deliveryFeeOre - g0.discountOre); });",
      );
    const items = pick(() => true);
    const at = items.indexOf(placeItem) + 1;
    const cancel = sorted.find((e) => e.key === 'POST /api/v1/orders/{orderId}/cancel')!.item;
    folders.set(folder, [
      signIn('customer', 'customerEmail'),
      pickCartItem,
      cartRequest('Fill the cart (5 × the item)', 'POST', '/api/v1/cart/items', {
        itemId: '{{cartItemId}}',
        optionIds: '__OPTIONS__',
        qty: 5,
      }),
      cartRequest('Deliver to Vesterbrogade 10', 'PUT', '/api/v1/cart/address', {
        providerId: '0000a0de-0000-4000-8000-000000000002',
        floor: '3',
        door: 'th',
      }),
      ...items.slice(0, at),
      replay,
      ...items.slice(at).filter((i) => i !== cancel),
      cartRequest('Add the item again', 'POST', '/api/v1/cart/items', {
        itemId: '{{cartItemId}}',
        optionIds: '__OPTIONS__',
        qty: 1,
      }),
      placePickup,
      cancel,
    ]);
  } else if (folder.startsWith('4b ')) {
    // Owner: the delivery order from "2d" is accepted, cooked and marked ready.
    const status = sorted.find((e) => e.key === `POST ${R}/orders/{orderId}/status`)!
      .item as ReturnType<typeof request>;
    const ready = {
      ...status,
      name: 'Mark it ready',
      request: {
        ...status.request,
        body: {
          mode: 'raw',
          raw: '{\n  "to": "ready",\n  "version": {{orderVersion}}\n}',
          options: { raw: { language: 'json' } },
        },
      },
    };
    const items = pick(() => true);
    const at = items.indexOf(status) + 1;
    folders.set(folder, [
      signIn('owner', 'ownerEmail'),
      ...items.slice(0, at),
      ready,
      ...items.slice(at),
    ]);
  } else if (folder.startsWith('4c ')) {
    // Pairing runs without Postman's cookie jar (like a separate tablet), so the owner stays
    // signed in for the removals that follow.
    const pair = sorted.find((e) => e.key === 'POST /api/v1/auth/device/pair')!.item as ReturnType<
      typeof request
    >;
    const tablet = {
      ...pair,
      event: [
        {
          listen: 'test',
          script: {
            type: 'text/javascript',
            exec: [
              "pm.test('kitchen screen session', () => pm.expect(pm.response.json().user.kind).to.eql('device'));",
            ],
          },
        },
      ],
      protocolProfileBehavior: { disableCookies: true },
    } as Item;
    folders.set(folder, [
      signIn('owner', 'ownerEmail'),
      ...pick(() => true).map((i) => (i === pair ? tablet : i)),
    ]);
  } else if (folder.startsWith('4d ')) {
    // The ready delivery order from "4b": the manager assigns it, the driver goes out and cannot
    // reach the customer; the manager sends it out again and the driver delivers it with cash.
    // Closing a delivered order ends the folder with the expected 409 ORDER_NOT_FAILED.
    const D = '/api/v1/delivery';
    const O = `${R}/orders/{orderId}`;
    const by = (key: string) => {
      const found = sorted.find((e) => e.key === key);
      if (!found) throw new Error(`Postman: no endpoint ${key}`);
      return found.item as ReturnType<typeof request>;
    };
    const again = (key: string, name: string) => ({ ...by(key), name });
    const list = by(`GET ${D}/tasks`);
    const history = {
      ...list,
      name: 'Delivery history',
      request: {
        ...list.request,
        url: {
          raw: `{{baseUrl}}${D}/tasks?status=history`,
          host: ['{{baseUrl}}'],
          path: ['api', 'v1', 'delivery', 'tasks'],
          query: [{ key: 'status', value: 'history' }],
        },
      },
    } as Item;
    const flow: Item[] = [
      signIn('manager', 'managerEmail'),
      by(`GET ${R}/drivers`),
      by(`POST ${O}/assign`),
      by(`POST ${O}/unassign`),
      again(`POST ${O}/assign`, 'Assign it again'),
      signIn('driver', 'driverEmail'),
      by(`POST ${D}/shifts/start`),
      by(`GET ${D}/shifts/current`),
      by(`GET ${D}/tasks`),
      by(`GET ${D}/tasks/{taskId}`),
      by(`POST ${D}/tasks/{taskId}/accept`),
      by(`POST ${D}/tasks/{taskId}/picked-up`),
      by(`POST ${D}/tasks/{taskId}/out-for-delivery`),
      by(`PUT ${D}/tasks/{taskId}/location`),
      signIn('customer', 'customerEmail'),
      by('GET /api/v1/orders/{orderId}/tracking'),
      signIn('driver', 'driverEmail'),
      by(`POST ${D}/tasks/{taskId}/fail`),
      signIn('manager', 'managerEmail'),
      by(`POST ${O}/delivery-retry`),
      again(`POST ${O}/assign`, 'Assign it for a second run'),
      signIn('driver', 'driverEmail'),
      again(`POST ${D}/tasks/{taskId}/accept`, 'Accept the second run'),
      again(`POST ${D}/tasks/{taskId}/picked-up`, 'Picked up (second run)'),
      again(`POST ${D}/tasks/{taskId}/out-for-delivery`, 'On the way (second run)'),
      by(`POST ${D}/tasks/{taskId}/complete`),
      history,
      by(`POST ${D}/shifts/{shiftId}/end`),
      signIn('manager', 'managerEmail'),
      by(`POST ${O}/delivery-close`),
    ];
    const used = new Set(flow);
    const missing = sorted.filter((e) => !used.has(e.item)).map((e) => e.key);
    if (missing.length) throw new Error(`Postman: 4d leaves out ${missing.join(', ')}`);
    folders.set(folder, flow);
  } else if (folder.startsWith('4e ')) {
    // The owner counts the cash of the shift that ended in "4d" (0 difference; managers may do
    // this too), records an offline refund on the delivered order, checks the summary and adjusts
    // the reconciled shift (owner only), then reads the reports (F20). One sign-in: the owner is
    // at the login rate limit.
    const by = (key: string) => {
      const found = sorted.find((e) => e.key === key);
      if (!found) throw new Error(`Postman: no endpoint ${key}`);
      return found.item as ReturnType<typeof request>;
    };
    const S = `${R}/shifts`;
    const list = by(`GET ${S}`);
    const toReconcile = {
      ...list,
      name: 'Shifts to reconcile',
      request: {
        ...list.request,
        url: {
          raw: '{{baseUrl}}/api/v1/merchant/restaurants/{{restaurantId}}/shifts?status=to_reconcile',
          host: ['{{baseUrl}}'],
          path: ['api', 'v1', 'merchant', 'restaurants', '{{restaurantId}}', 'shifts'],
          query: [{ key: 'status', value: 'to_reconcile' }],
        },
      },
    } as Item;
    const flow: Item[] = [
      signIn('owner', 'ownerEmail'),
      toReconcile,
      by(`GET ${S}/{shiftId}`),
      by(`POST ${S}/{shiftId}/reconcile`),
      by(`POST ${R}/orders/{orderId}/mark-paid`),
      by(`POST ${R}/orders/{orderId}/refunds`),
      by(`GET ${R}/payments/summary`),
      by(`GET ${R}/payments/export`),
      by(`POST ${S}/{shiftId}/adjustments`),
      // Reports (F20): managers read the first five; the CSV and statements are the owner's.
      by('GET /api/v1/merchant/overview'),
      by(`GET ${R}/reports/summary`),
      by(`GET ${R}/reports/items`),
      by(`GET ${R}/reports/fulfilment`),
      by(`GET ${R}/reports/cancellations`),
      by(`GET ${R}/reports/drivers`),
      by(`GET ${R}/reports/orders.csv`),
      by(`GET ${R}/reports/statements`),
      by(`GET ${R}/reports/statements/{period}`),
      by(`GET ${R}/reports/statements/{period}.pdf`),
      // Terminal integration (F24): a signed sandbox webhook, then the matching queue.
      by('POST /api/v1/webhooks/pos/{provider}'),
      by(`GET ${R}/terminal-transactions`),
      by(`POST ${R}/terminal-transactions/{txId}/match`),
      by(`POST ${R}/terminal-transactions/{txId}/unmatch`),
    ];
    const used = new Set<Item>([...flow, list]);
    const missing = sorted.filter((e) => !used.has(e.item)).map((e) => e.key);
    if (missing.length) throw new Error(`Postman: 4e leaves out ${missing.join(', ')}`);
    folders.set(folder, flow);
  } else if (folder.startsWith('4f ')) {
    // The customer places a fresh pickup order; the kitchen (staff login) cooks it.
    const by = (key: string) => {
      const found = sorted.find((e) => e.key === key);
      if (!found) throw new Error(`Postman: no endpoint ${key}`);
      return found.item as ReturnType<typeof request>;
    };
    const place = [...entries.entries()]
      .find(([name]) => name.startsWith('2d '))![1]
      .find((e) => e.key === 'POST /api/v1/checkouts')!.item as ReturnType<typeof request>;
    const K = `${R}/kitchen/orders/{orderId}`;
    const status = by(`POST ${K}/status`);
    const from = (prefix: string, key: string) =>
      [...entries.entries()]
        .find(([name]) => name.startsWith(prefix))![1]
        .find((e) => e.key === key)!.item as ReturnType<typeof request>;
    const paid = from('4e ', `POST ${R}/orders/{orderId}/mark-paid`);
    const handOver = from('4b ', `POST ${R}/orders/{orderId}/status`);
    folders.set(folder, [
      signIn('customer', 'customerEmail'),
      pickCartItem,
      {
        name: 'Add the item to the cart',
        event: [
          {
            listen: 'test',
            script: {
              type: 'text/javascript',
              exec: saveIds('POST', '/api/v1/cart/items'),
            },
          },
        ],
        request: {
          method: 'POST',
          header: [],
          body: {
            mode: 'raw',
            raw: '{\n  "itemId": "{{cartItemId}}",\n  "optionIds": {{cartOptionIds}},\n  "qty": 1\n}',
            options: { raw: { language: 'json' } },
          },
          url: {
            raw: '{{baseUrl}}/api/v1/cart/items',
            host: ['{{baseUrl}}'],
            path: ['api', 'v1', 'cart', 'items'],
          },
        },
      },
      {
        ...place,
        name: 'Place a pickup order for the kitchen',
        request: {
          ...place.request,
          body: {
            mode: 'raw',
            raw: JSON.stringify(
              {
                groups: [
                  {
                    restaurantId: '{{cartRestaurantId}}',
                    fulfilment: 'pickup',
                    paymentMethod: 'pay_at_pickup',
                  },
                ],
              },
              null,
              2,
            ),
            options: { raw: { language: 'json' } },
          },
        },
      },
      signIn('kitchen', 'kitchenEmail'),
      by(`GET ${R}/kitchen/queue`),
      by(`GET ${K}/ticket`),
      by(`POST ${K}/accept`),
      by(`POST ${K}/items/{itemId}/done`),
      by(`DELETE ${K}/items/{itemId}/done`),
      status,
      {
        ...status,
        name: 'Bump to ready',
        request: {
          ...status.request,
          body: {
            mode: 'raw',
            raw: '{\n  "to": "ready",\n  "version": {{orderVersion}}\n}',
            options: { raw: { language: 'json' } },
          },
        },
      },
      by(`POST ${K}/acknowledge`),
      // Paid and handed over: an unfinished order would count against the customer's COD limit.
      signIn('owner', 'ownerEmail'),
      {
        ...paid,
        name: 'Paid at the counter in cash (the pickup order)',
        request: {
          ...paid.request,
          body: {
            mode: 'raw',
            raw: '{\n  "method": "cash",\n  "amountOre": {{orderTotal}}\n}',
            options: { raw: { language: 'json' } },
          },
          description:
            'The customer pays the whole amount (`orderTotal`, saved when the order was placed) at the counter.',
        },
      },
      {
        ...handOver,
        name: 'Handed over to the customer (picked up)',
        request: {
          ...handOver.request,
          body: {
            mode: 'raw',
            raw: '{\n  "to": "picked_up",\n  "version": {{orderVersion}}\n}',
            options: { raw: { language: 'json' } },
          },
        },
      },
    ]);
  } else if (folder.startsWith('2e ')) {
    // The VAPID key is public; the rest belongs to the signed-in customer. F25 last: the customer
    // pays a pickup order online; the sandbox provider's signed webhook releases it.
    const online = (k: string) =>
      k.includes('/webhooks/payments/') || k.endsWith('/payment-status');
    const by = (key: string) => {
      const found = sorted.find((e) => e.key === key);
      if (!found) throw new Error(`Postman: no endpoint ${key}`);
      return found.item as ReturnType<typeof request>;
    };
    const place = [...entries.entries()]
      .find(([name]) => name.startsWith('2d '))![1]
      .find((e) => e.key === 'POST /api/v1/checkouts')!.item as ReturnType<typeof request>;
    const status = by('GET /api/v1/checkouts/{checkoutId}/payment-status');
    folders.set(folder, [
      ...pick((k) => k.endsWith('/push/public-key')),
      signIn('customer', 'customerEmail'),
      ...pick((k) => !k.endsWith('/push/public-key') && !online(k)),
      pickCartItem,
      {
        name: 'Add the item to the cart (online order)',
        request: {
          method: 'POST',
          header: [],
          body: {
            mode: 'raw',
            raw: '{\n  "itemId": "{{cartItemId}}",\n  "optionIds": {{cartOptionIds}},\n  "qty": 1\n}',
            options: { raw: { language: 'json' } },
          },
          url: {
            raw: '{{baseUrl}}/api/v1/cart/items',
            host: ['{{baseUrl}}'],
            path: ['api', 'v1', 'cart', 'items'],
          },
        },
      },
      {
        ...place,
        name: 'Place a pickup order paid online (card)',
        event: [
          ...(place.event ?? []).filter((e) => e.listen === 'prerequest'),
          {
            listen: 'test',
            script: {
              type: 'text/javascript',
              exec: [
                'const b = pm.response.json();',
                "pm.test('placed, waiting for payment', () => pm.expect(b.orders[0].status).to.eql('awaiting_payment'));",
                "pm.collectionVariables.set('onlineCheckoutId', b.id);",
                "pm.collectionVariables.set('onlineOrderId', b.orders[0].id);",
                "if (b.paymentSession) pm.collectionVariables.set('paymentSessionId', b.paymentSession.sessionId);",
              ],
            },
          },
        ],
        request: {
          ...place.request,
          body: {
            mode: 'raw',
            raw: JSON.stringify(
              {
                groups: [
                  {
                    restaurantId: '{{cartRestaurantId}}',
                    fulfilment: 'pickup',
                    paymentMethod: 'online_card',
                  },
                ],
              },
              null,
              2,
            ),
            options: { raw: { language: 'json' } },
          },
          description:
            'F25: needs `PAYMENTS_SANDBOX_WEBHOOK_SECRET` in the API’s .env (else 409 `ONLINE_PAYMENT_UNAVAILABLE`). The order waits as `awaiting_payment`, invisible to the pizzeria; `paymentSession.url` is the provider’s hosted page. Saves `onlineCheckoutId`, `onlineOrderId` and `paymentSessionId`.',
        },
      },
      status,
      by('POST /api/v1/webhooks/payments/{provider}'),
      { ...status, name: 'Payment status after the webhook (paid)' },
    ]);
  } else if (folder.startsWith('3 ')) {
    folders.set(folder, [
      signIn('customer', 'customerEmail'),
      ...pick((k) => APPLICANT.has(k)),
      signIn('owner', 'ownerEmail'),
      ...pick((k) => !APPLICANT.has(k)),
    ]);
  } else if (folder.includes('Merchant')) {
    folders.set(folder, [signIn('owner', 'ownerEmail'), ...pick(() => true)]);
  } else if (folder.includes('Admin')) {
    // F21: right after starting a support session, use it on the restaurant's merchant routes.
    const items = pick(() => true);
    const start = sorted.find((e) => e.key === 'POST /api/v1/admin/support-sessions')?.item;
    const actAsSupport = {
      name: 'Act as support: read the menu (X-Support-Session)',
      event: [
        {
          listen: 'test',
          script: {
            type: 'text/javascript',
            exec: ["pm.test('support session works', () => pm.response.to.have.status(200));"],
          },
        },
      ],
      request: {
        method: 'GET',
        header: [{ key: 'X-Support-Session', value: '{{supportSessionId}}' }],
        url: {
          raw: '{{baseUrl}}/api/v1/merchant/restaurants/{{restaurantId}}/menu',
          host: ['{{baseUrl}}'],
          path: ['api', 'v1', 'merchant', 'restaurants', '{{restaurantId}}', 'menu'],
        },
        description:
          'The admin token plus `X-Support-Session` opens this restaurant’s merchant routes for 30 minutes: profile, hours, pause, uploads, zones, menu and prices, reading orders and reports. Staff, money and order actions answer 403. Every change is tagged with the session in the activity log, and the owners get an email.',
      },
    };
    const at = start ? items.indexOf(start) + 1 : items.length;
    folders.set(folder, [
      {
        ...adminStep1!,
        name: 'Sign in as admin, step 1 (skipped if already signed in)',
        event: [
          {
            listen: 'prerequest',
            script: { type: 'text/javascript', exec: SKIP_IF_SIGNED_IN('adminEmail', []) },
          },
          ...((adminStep1 as { event?: object[] }).event ?? []),
        ],
      } as Item,
      adminStep2!,
      ...items.slice(0, at),
      actAsSupport,
      ...items.slice(at),
    ]);
  } else if (folder === '2 · Public') {
    folders.set(folder, [...pick(() => true), ...f26Examples(sorted)]);
  } else {
    folders.set(
      folder,
      pick(() => true),
    );
  }
}

// ---------- F26: filter and sort examples (demo data) ----------

/** A copy of a generated request with the given query (each example checks its own result). */
function variantOf(
  sorted: { key: string; item: Item }[],
  key: string,
  name: string,
  query: Record<string, string>,
  tests: string[],
): Item {
  const base = sorted.find((e) => e.key === key);
  if (!base) throw new Error(`No request for ${key}`);
  const item = JSON.parse(JSON.stringify(base.item)) as Item & {
    request: { url: { raw: string; query?: { key: string; value: string; disabled?: boolean }[] } };
  };
  const url = item.request.url;
  const keep = (url.query ?? []).filter((q) => !q.disabled && !(q.key in query));
  url.query = [
    ...keep,
    ...Object.entries(query).map(([k, value]) => ({ key: k, value, description: 'F26' })),
  ];
  url.raw = `${url.raw.split('?')[0]}?${url.query.map((q) => `${q.key}=${q.value}`).join('&')}`;
  return {
    ...item,
    name,
    event: [{ listen: 'test', script: { type: 'text/javascript', exec: tests } }],
  } as Item;
}

function f26Examples(sorted: { key: string; item: Item }[]): Item[] {
  const menu = 'GET /api/v1/restaurants/{slug}/menu';
  const items = 'const items = pm.response.json().categories.flatMap((c) => c.items);';
  return [
    variantOf(
      sorted,
      menu,
      'Menu without gluten or milk (contains or may contain)',
      { excludeAllergens: 'gluten,milk' },
      [
        items,
        "pm.test('some items left', () => pm.expect(items.length).to.be.above(0));",
        "pm.test('none has gluten or milk', () => pm.expect(items.flatMap((i) => i.allergens.map((a) => a.code))).to.not.include.members(['gluten']).and.not.include.members(['milk']));",
        "pm.test('the allergen notice is shown', () => pm.expect(pm.response.json().notice.da).to.be.a('string'));",
      ],
    ),
    variantOf(
      sorted,
      menu,
      'Vegetarian menu up to 80 kr. (from-price: cheapest variant)',
      { dietary: 'vegetarian', maxPriceOre: '8000' },
      [
        items,
        "pm.test('vegetarian and at most 80 kr.', () => { pm.expect(items.length).to.be.above(0); items.forEach((i) => { pm.expect(i.dietaryFlags).to.include('vegetarian'); pm.expect(i.fromPriceOre).to.be.at.most(8000); }); });",
      ],
    ),
    variantOf(sorted, menu, 'Menu text search (case-insensitive, da/en)', { q: 'VAND' }, [
      items,
      "pm.test('finds Danskvand', () => pm.expect(items.map((i) => i.nameDa)).to.include('Danskvand 0,5 l'));",
    ]),
    variantOf(
      sorted,
      'GET /api/v1/search',
      'Search dishes by price (cheapest first, up to 100 kr.)',
      { sort: 'price_asc', maxPriceOre: '10000' },
      [
        'const dishes = pm.response.json().items.flatMap((r) => r.dishes);',
        "pm.test('dishes within the range, cheapest first', () => { pm.expect(dishes.length).to.be.above(0); dishes.forEach((d) => pm.expect(d.fromPriceOre).to.be.at.most(10000)); });",
      ],
    ),
    variantOf(
      sorted,
      'GET /api/v1/restaurants',
      'Restaurants rated 4 or more, best rated first',
      { minRating: '4', sort: 'rating' },
      [
        'const list = pm.response.json().items;',
        "pm.test('only shown ratings of 4 or more', () => { pm.expect(list.length).to.be.above(0); list.forEach((r) => pm.expect(r.rating.average).to.be.at.least(4)); });",
      ],
    ),
  ];
}

/** What a folder is for and who signs in; shown in Postman's folder docs. */
const FOLDER_DOCS: Record<string, string> = {
  '1 ': 'Registration, sign-in, password reset, the session and privacy (consents, export, delete). Ends by signing out.',
  '1b': 'The same sign-in for the phone app: header `x-rdk-client: native`, tokens in the JSON body, no cookies.',
  '2 ': 'No sign-in needed: health, cities, restaurants, menus, search and banners, with filter examples.',
  '2b': 'Address search is public; saved addresses belong to the signed-in customer.',
  '2c': 'A customer’s cart: add, change, choose address and time, remove.',
  '2d': 'Price the cart, place an order, repeat it safely, report a problem, and cancel a second order. The delivery order continues in 4b, 4d and 4e.',
  '2e': 'The customer’s messages, reviews, favourites, "order again" and an online payment confirmed by a signed sandbox webhook.',
  '3 ': 'A customer applies as a restaurant (approved in folder 8); then the owner’s company, restaurants and terminals.',
  '4 ': 'The owner’s restaurant: profile, pause, preparation time, go live.',
  '4b': 'The owner accepts, cooks and readies the delivery order of 2d.',
  '4c': 'Staff list, invitations, roles, and kitchen screens with a pairing code.',
  '4d': 'The manager assigns the ready order of 4b; the driver delivers it on the second try and ends the shift.',
  '4e': 'Cash count, refunds, exports, reports, statements and terminal payments (owner).',
  '4f': 'A new pickup order from the kitchen’s screen: accept, tick items, ready, then paid and handed over.',
  '5 ': 'Weekly hours and exceptions for single days (owner).',
  '6 ': 'Image upload in three steps: presign, upload the file to storage, complete.',
  '7 ': 'Categories, items, variants, options, combos, order and CSV import; what is created here is deleted at the end.',
  '7b': 'Delivery zones, coupons and timed offers; what is created here is deleted at the end.',
  '8 ': 'The back office with the super admin account: applications, orders, customers, complaints, platform content, settings, admins.',
};

const collection = {
  info: {
    name: 'Restaurant DK API',
    description: [
      'Every endpoint of the API, with example requests, saved example responses and tests. Generated from the OpenAPI document by `npm run postman` in `backend/`.',
      '',
      '## Try one endpoint',
      '1. Start the API (`npm run dev`) and, for messages and images, the worker (`npm run dev:worker`). The demo data comes from `npm run db:seed:dev`.',
      '2. Run a sign-in in **0 · Start here**: owner, manager, cashier, kitchen, driver, customer or admin. Cookies and the CSRF header are handled for you.',
      '3. Open any request and press **Send**. Its docs list what it **Needs**: ids such as `{{itemId}}` are saved by earlier requests.',
      '4. The saved examples under each request show a success and the documented errors.',
      '',
      '## Run everything',
      '**Run collection** goes through all folders in order, as one long story (order → kitchen → driver → cash → reports). Set the delay to **250 ms**: the API allows 300 requests per minute, and 30 sign-ins per 15 minutes, so wait 15 minutes before a second full run. Some steps are refused on purpose ("planned error").',
      '',
      '## Other environments',
      `Change the collection variable \`baseUrl\` (now ${baseUrl}). Folders 0–8 create and change data: local or staging only. Against production run only **9 · Safe for production**.`,
      '',
      'The two signed webhooks (payments in 2e, terminal in 4e) need `paymentsSandboxSecret` and `posSandboxSecret` to equal `PAYMENTS_SANDBOX_WEBHOOK_SECRET` and `POS_SANDBOX_WEBHOOK_SECRET` in `backend/.env`.',
      '',
      `All demo accounts use the password \`${DEMO.password}\`.`,
    ].join('\n'),
    schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
  },
  event: [
    { listen: 'prerequest', script: { type: 'text/javascript', exec: COLLECTION_PRE } },
    { listen: 'test', script: { type: 'text/javascript', exec: COLLECTION_TEST } },
  ],
  variable: Object.entries(variables).map(([key, value]) => ({ key, value })),
  // Some requests appear in several folders.
  item: [
    startHere,
    ...[...folders.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, item]) => ({
        name,
        description: FOLDER_DOCS[name.split(' ')[0]!.padEnd(2)] ?? '',
        item,
      })),
  ] as unknown as PostmanItem[],
};

const api = doc as unknown as OpenApiDoc;
// The JSON round trip gives every request its own copy.
collection.item = JSON.parse(JSON.stringify(collection.item)) as PostmanItem[];
const unmatched = addTests(collection.item, api);
if (unmatched.length) throw new Error(`No documented operation for: ${unmatched.join(', ')}`);
collection.item.push(productionSafeFolder(api) as unknown as PostmanItem);
assignIds(collection.item);
addNeeds(collection.item, variables);
const examples = addExamples(collection.item, api, {
  previous: OUT,
  ...(REPORT ? { report: REPORT } : {}),
});

writeFileSync(OUT, `${JSON.stringify(collection, null, 1)}\n`);
const endpoints = Object.values(doc.paths).reduce((n, ops) => n + Object.keys(ops).length, 0);
console.log(`Wrote ${OUT} (${endpoints} endpoints).`);
console.log(
  `Examples: ${examples.recorded} from a real run, ${examples.derived} from the API docs.`,
);

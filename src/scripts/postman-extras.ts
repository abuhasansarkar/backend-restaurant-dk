/**
 * Written next to the main collection by `npm run postman`:
 * - environments for local, staging and production (secrets left blank outside local);
 * - a read-only production smoke collection: safe to run against the live API at any time
 *   (it signs nobody in, creates nothing and changes nothing).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  COLLECTION_CHECKS,
  environment,
  findOperation,
  jsonSchemaOf,
  type EnvVar,
  type OpenApiDoc,
} from './postman-tests.js';

const DIR = resolve(import.meta.dirname, '../../postman');

interface Local {
  baseUrl: string;
  password: string;
  emails: Record<string, string>;
  adminTotpSecret: string;
  posSandboxSecret: string;
  paymentsSandboxSecret: string;
}

function environments(local: Local): Record<string, EnvVar[]> {
  const common = (o: {
    baseUrl: string;
    secrets: boolean;
    maxResponseMs: string;
    docsEnabled: string;
  }): EnvVar[] => [
    { key: 'baseUrl', value: o.baseUrl },
    { key: 'maxResponseMs', value: o.maxResponseMs },
    { key: 'docsEnabled', value: o.docsEnabled },
    { key: 'slug', value: o.secrets ? 'demo-pizzeria' : '' },
    { key: 'smokeLat', value: '55.6731' },
    { key: 'smokeLng', value: '12.5615' },
    // The full collection signs in with these: only ever for local and staging test data.
    ...Object.entries(local.emails).map(([key, value]) => ({
      key,
      value: o.secrets ? value : '',
    })),
    { key: 'password', value: o.secrets ? local.password : '', type: 'secret' },
    { key: 'adminTotpSecret', value: o.secrets ? local.adminTotpSecret : '', type: 'secret' },
    { key: 'posSandboxSecret', value: o.secrets ? local.posSandboxSecret : '', type: 'secret' },
    {
      key: 'paymentsSandboxSecret',
      value: o.secrets ? local.paymentsSandboxSecret : '',
      type: 'secret',
    },
  ];
  return {
    local: common({
      baseUrl: local.baseUrl,
      secrets: true,
      maxResponseMs: '3000',
      docsEnabled: 'true',
    }),
    staging: common({
      baseUrl: 'https://api.staging.example.dk',
      secrets: false,
      maxResponseMs: '2000',
      docsEnabled: 'false',
    }),
    production: common({
      baseUrl: 'https://api.example.dk',
      secrets: false,
      maxResponseMs: '1500',
      docsEnabled: 'false',
    }),
  };
}

// ---------- production smoke collection ----------

const js = (exec: string[]) => ({ type: 'text/javascript', exec });

function req(
  name: string,
  method: string,
  path: string,
  tests: string[],
  extra: { header?: { key: string; value: string }[]; body?: string; query?: string } = {},
) {
  const segments = path.split('/').filter(Boolean);
  return {
    name,
    event: [{ listen: 'test', script: js(tests) }],
    request: {
      method,
      header: extra.header ?? [],
      ...(extra.body !== undefined
        ? { body: { mode: 'raw', raw: extra.body, options: { raw: { language: 'json' } } } }
        : {}),
      url: {
        raw: `{{baseUrl}}/${segments.join('/')}${extra.query ? `?${extra.query}` : ''}`,
        host: ['{{baseUrl}}'],
        path: segments,
        ...(extra.query
          ? {
              query: extra.query.split('&').map((q) => {
                const [key, value] = q.split('=');
                return { key, value };
              }),
            }
          : {}),
      },
    },
  };
}

function smokeCollection(doc: OpenApiDoc) {
  const schemaTest = (method: string, path: string) => {
    const op = findOperation(doc, method, path.split('/').filter(Boolean))?.op;
    const schema = op?.responses['200']?.content?.['application/json']?.schema;
    return schema
      ? [
          `pm.test('body matches the API docs', () => pm.response.to.have.jsonSchema(${JSON.stringify(jsonSchemaOf(schema, doc))}));`,
        ]
      : [];
  };
  const ok = (method: string, path: string) => [
    "pm.test('status 200', () => pm.response.to.have.status(200));",
    ...schemaTest(method, path),
  ];
  const problem = (status: number | number[], codes: string[]) => {
    const list = Array.isArray(status) ? status : [status];
    return [
      `pm.test('refused: ${list.join(' or ')} ${codes.join('|')}', () => {`,
      `  pm.expect(${JSON.stringify(list)}).to.include(pm.response.code);`,
      `  pm.expect(${JSON.stringify(codes)}).to.include(pm.response.json().code);`,
      '});',
    ];
  };
  const json = (o: unknown) => JSON.stringify(o, null, 2);

  const health = [
    req('Liveness', 'GET', '/health/live', [
      "pm.test('alive', () => { pm.response.to.have.status(200); pm.expect(pm.response.json().status).to.eql('ok'); });",
    ]),
    req('Readiness (database, Redis, storage)', 'GET', '/health/ready', [
      "pm.test('ready', () => { pm.response.to.have.status(200); pm.expect(pm.response.json().status).to.eql('ok'); });",
    ]),
  ];
  const publicApi = [
    req('Cuisines', 'GET', '/api/v1/cuisines', ok('GET', '/api/v1/cuisines')),
    req('Banners', 'GET', '/api/v1/banners', ok('GET', '/api/v1/banners')),
    req(
      'Restaurants for an address',
      'GET',
      '/api/v1/restaurants',
      [
        ...ok('GET', '/api/v1/restaurants'),
        "pm.test('not cached', () => pm.expect(pm.response.headers.get('cache-control')).to.include('no-store'));",
      ],
      { query: 'lat={{smokeLat}}&lng={{smokeLng}}' },
    ),
    req(
      'A restaurant page (set the slug variable)',
      'GET',
      '/api/v1/restaurants/{{slug}}',
      ok('GET', '/api/v1/restaurants/{slug}'),
    ),
    // F26/F28: categories, items and (when the restaurant has any) combos.
    req(
      "The restaurant's menu (set the slug variable)",
      'GET',
      '/api/v1/restaurants/{{slug}}/menu',
      ok('GET', '/api/v1/restaurants/{slug}/menu'),
    ),
  ];
  const security = [
    req('My account needs a session', 'GET', '/api/v1/me/session', problem(401, ['UNAUTHORIZED'])),
    req(
      'Merchant API needs a session',
      'GET',
      '/api/v1/merchant/me',
      problem(401, ['UNAUTHORIZED']),
    ),
    req(
      'Admin API needs a session',
      'GET',
      '/api/v1/admin/audit-logs',
      problem(401, ['UNAUTHORIZED']),
    ),
    // F29/F30: the most sensitive admin endpoints (bank details, event replay) refuse without a session.
    req(
      'DAC7 export needs a session',
      'GET',
      '/api/v1/admin/exports/dac7',
      [
        ...problem(401, ['UNAUTHORIZED']),
        "pm.test('no file', () => pm.expect(pm.response.headers.get('content-type')).to.not.include('text/csv'));",
      ],
      { query: 'year=2025' },
    ),
    req(
      'Outbox replay needs a session',
      'POST',
      '/api/v1/admin/outbox/1/replay',
      problem(401, ['UNAUTHORIZED']),
      {
        header: [{ key: 'Content-Type', value: 'application/json' }],
        body: json({ reason: 'Smoke test, must be refused' }),
      },
    ),
    req(
      'Wrong password is refused (unknown account)',
      'POST',
      '/api/v1/auth/login',
      [
        // 429 once the sign-in limit for this IP is used up: refused either way.
        ...problem([401, 429], ['INVALID_CREDENTIALS', 'RATE_LIMITED']),
        "pm.test('sets no session', () => pm.expect(pm.cookies.has('rdk_access')).to.eql(false));",
      ],
      {
        header: [{ key: 'Content-Type', value: 'application/json' }],
        body: json({ email: 'smoke-test@nonexistent.invalid', password: 'not-the-password-123' }),
      },
    ),
    req(
      'Checkout without an Idempotency-Key is refused',
      'POST',
      '/api/v1/checkouts',
      problem(400, ['IDEMPOTENCY_KEY_REQUIRED']),
      { header: [{ key: 'Content-Type', value: 'application/json' }], body: '{}' },
    ),
    req(
      'Unsigned payment webhook is refused',
      'POST',
      '/api/v1/webhooks/payments/default',
      problem([400, 404], ['WEBHOOK_INVALID', 'NOT_FOUND']),
      {
        header: [{ key: 'Content-Type', value: 'application/json' }],
        body: json({ id: 'evt_smoke', type: 'payment.succeeded', data: {} }),
      },
    ),
    req(
      'CORS: another site is not allowed',
      'OPTIONS',
      '/api/v1/me/session',
      [
        "pm.test('origin not echoed', () => pm.expect(pm.response.headers.get('access-control-allow-origin')).to.not.eql('https://evil.example'));",
      ],
      {
        header: [
          { key: 'Origin', value: 'https://evil.example' },
          { key: 'Access-Control-Request-Method', value: 'POST' },
        ],
      },
    ),
    req('Unknown route is a 404 problem', 'GET', '/api/v1/smoke-no-such-route', [
      ...problem(404, ['NOT_FOUND']),
    ]),
    req('API docs only where enabled', 'GET', '/api/v1/openapi.json', [
      "const on = String(pm.variables.get('docsEnabled')) === 'true';",
      "pm.test(on ? 'docs served' : 'docs hidden', () => pm.response.to.have.status(on ? 200 : 404));",
    ]),
  ];
  // The CORS preflight and the docs JSON are not API problems; the rest get the shared checks.
  const checks = [
    "if (pm.info.requestName === 'CORS: another site is not allowed') return;",
    ...COLLECTION_CHECKS,
  ];
  return {
    info: {
      name: 'Restaurant DK API · production smoke (read-only)',
      description: [
        'Read-only checks that are safe against any environment, production included: health, security headers, public pages, response times and that protected routes refuse anonymous callers.',
        'It signs nobody in and changes no data. Pick an environment (local, staging or production) and set `slug` to a live restaurant.',
        '',
        'Newman: `npx newman run postman/restaurant-dk.production-smoke.postman_collection.json -e postman/environments/production.postman_environment.json`',
      ].join('\n'),
      schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
    },
    event: [{ listen: 'test', script: js(['(() => {', ...checks, '})();']) }],
    variable: [
      { key: 'baseUrl', value: 'http://localhost:4000' },
      { key: 'slug', value: 'demo-pizzeria' },
      { key: 'smokeLat', value: '55.6731' },
      { key: 'smokeLng', value: '12.5615' },
      { key: 'maxResponseMs', value: '1500' },
      { key: 'docsEnabled', value: 'false' },
    ],
    item: [
      { name: '1 · Health', item: health },
      { name: '2 · Public API', item: publicApi },
      { name: '3 · Security', item: security },
    ],
  };
}

/** Writes the environments and the smoke collection; returns the paths written. */
export function writeExtras(doc: OpenApiDoc, local: Local): string[] {
  const written: string[] = [];
  const write = (file: string, data: unknown) => {
    const path = resolve(DIR, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`);
    written.push(path);
  };
  for (const [name, values] of Object.entries(environments(local))) {
    write(
      `environments/${name}.postman_environment.json`,
      environment(`Restaurant DK · ${name}`, values),
    );
  }
  write('restaurant-dk.production-smoke.postman_collection.json', smokeCollection(doc));
  return written;
}

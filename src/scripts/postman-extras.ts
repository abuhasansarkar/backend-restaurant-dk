/**
 * The last folder of the collection: read-only checks that are safe against the live API at any
 * time (they sign nobody in, create nothing and change nothing).
 */
import { findOperation, jsonSchemaOf, type OpenApiDoc } from './postman-tests.js';

export const PRODUCTION_SAFE_FOLDER = '9 · Safe for production (read-only checks)';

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
    // Anonymous on purpose, also when Postman holds a session.
    protocolProfileBehavior: { disableCookies: true },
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

/** Folder 9: point `baseUrl` and `slug` at the environment to check, then run only this folder. */
export function productionSafeFolder(doc: OpenApiDoc) {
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
        "pm.test('sets no session', () => pm.expect(String(pm.response.headers.get('set-cookie'))).to.not.include('rdk_access'));",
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
  return {
    name: PRODUCTION_SAFE_FOLDER,
    description: [
      'The only folder to run against production: health, public pages, response times, security headers, and protected routes refusing anonymous callers. It signs nobody in and changes no data.',
      '',
      'Set the collection variables `baseUrl` (e.g. `https://api.example.dk`), `slug` (a live restaurant) and `docsEnabled` (`false` in production), then **Run folder**.',
    ].join('\n'),
    item: [
      { name: 'Health', item: health },
      { name: 'Public API', item: publicApi },
      { name: 'Security', item: security },
    ],
  };
}

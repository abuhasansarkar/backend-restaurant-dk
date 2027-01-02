import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { cookieDomainProblem } from '../config/app-config.js';
import { loadEnv, InvalidEnvironmentError } from '../config/env.js';

// Check a separate deployment file without inheriting development credentials.
const file = process.argv[2] ?? '.env.launch.private';
const input = parseEnv(readFileSync(file, 'utf8'));
const missing = new Set<string>();
try {
  if (cookieDomainProblem(loadEnv(input))) missing.add('COOKIE_DOMAIN');
} catch (err) {
  if (!(err instanceof InvalidEnvironmentError)) throw err;
  for (const issue of err.issues) missing.add(issue.split(':')[0]!);
}
for (const key of [
  'S3_ENDPOINT',
  'S3_PUBLIC_BUCKET',
  'S3_ACCESS_KEY_ID',
  'S3_SECRET_ACCESS_KEY',
  'MEDIA_PUBLIC_BASE_URL',
  'ADDRESS_API_KEY',
  'EMAIL_FROM',
  'EMAIL_LEGAL_FOOTER',
  'SALES_INBOX_EMAIL',
  'VAPID_PUBLIC_KEY',
  'VAPID_PRIVATE_KEY',
  'VAPID_SUBJECT',
  'SENTRY_DSN',
]) {
  if (!input[key]?.trim()) missing.add(key);
}
if (!input.SMTP_HOST?.trim() && !input.SMTP_URL?.trim()) missing.add('SMTP_HOST');
if (input.NODE_ENV !== 'production') missing.add('NODE_ENV');
if (input.HIBP_ENABLED !== 'true') missing.add('HIBP_ENABLED');
// The number of proxies in front: 1, or 2 when Cloudflare is in front of a proxy on the server.
// Too low gives all visitors the proxy's IP (one shared rate limit), too high lets them choose theirs.
if (!['1', '2'].includes(input.TRUST_PROXY ?? '')) missing.add('TRUST_PROXY');
if (input.API_DOCS_ENABLED === 'true') missing.add('API_DOCS_ENABLED');
if (['debug', 'trace'].includes(input.LOG_LEVEL ?? '')) missing.add('LOG_LEVEL');
// The API must not be reachable around the proxy.
if (!input.HOST?.trim()) missing.add('HOST');
const SITE = 'https://restaurant.starpay.dk';
for (const key of ['APP_PUBLIC_URL', 'CORS_ORIGINS']) {
  if (input[key] !== SITE) missing.add(key);
}
if (![SITE, 'https://restaurant-api.starpay.dk'].includes(input.API_PUBLIC_URL ?? '')) {
  missing.add('API_PUBLIC_URL');
}
if (missing.size) {
  process.stderr.write('Review these launch settings: ' + [...missing].sort().join(', ') + '\n');
  process.exitCode = 1;
} else {
  process.stdout.write(
    'Backend configuration validated. Now try the services themselves with npm run check:services.\n',
  );
}

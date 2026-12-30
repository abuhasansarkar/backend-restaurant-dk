import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { loadEnv } from '../../config/env.js';
import { createMailer, createObjectStorage } from '../../config/providers.js';

// This smoke test writes one disposable object and one message to local Mailpit.
const env = loadEnv(parseEnv(readFileSync('.env', 'utf8')));
const frontend = parseEnv(readFileSync('../frontend/.env', 'utf8'));
assert.equal(env.NODE_ENV, 'development');
assert.equal(env.API_PUBLIC_URL, 'http://localhost:4000');
assert.equal(env.APP_PUBLIC_URL, 'http://localhost:3000');
assert.equal(frontend.NEXT_PUBLIC_API_URL, env.API_PUBLIC_URL);
assert.equal(frontend.NEXT_PUBLIC_SITE_URL, env.APP_PUBLIC_URL);
assert.equal(env.S3_ENDPOINT, 'http://localhost:19000');
assert.equal(env.SMTP_URL, 'smtp://127.0.0.1:11025');
assert.equal(env.SMS_PROVIDER, 'console');

async function get(url: string) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15000) });
  assert.equal(response.status, 200, url);
  return response;
}

await get(env.API_PUBLIC_URL + '/health/ready');
await get(env.API_PUBLIC_URL + '/api/v1/restaurants/demo-pizzeria');
for (const path of ['/', '/en', '/login', '/r/demo-pizzeria']) {
  await get(env.APP_PUBLIC_URL + path);
}
const sitemap = await get(env.APP_PUBLIC_URL + '/sitemap.xml');
assert.ok((await sitemap.text()).includes(env.APP_PUBLIC_URL + '/r/demo-pizzeria'));
process.stdout.write('API, language routes, restaurant and sitemap passed.\n');

const storage = createObjectStorage(env);
const id = randomUUID();
const key = 'checks/' + id;
await storage.put(key, Buffer.from(id), 'text/plain');
try {
  assert.equal((await storage.get(key)).toString(), id);
} finally {
  await storage.delete([key]);
}
assert.equal(await storage.head(key), null);
process.stdout.write('MinIO upload, read and cleanup passed.\n');

await createMailer(env).send({ to: 'demo@restaurant.test', subject: id, text: 'Local check' });
const inbox = await get('http://localhost:18025/api/v1/messages');
const data = (await inbox.json()) as { messages: { Subject: string }[] };
assert.ok(data.messages.some((message) => message.Subject === id));
process.stdout.write('Mailpit received the message.\n');

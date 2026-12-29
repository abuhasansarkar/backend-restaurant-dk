import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseArgs, parseEnv } from 'node:util';
import { isR2, serviceEnvSchema } from '../config/env.js';
import { createMailer, createObjectStorage } from '../config/providers.js';
import { GatewayApiSmsProvider } from '../integrations/sms/http-sms-providers.js';
import { uploadCorsRules } from '../integrations/storage/bucket-setup.js';

/* eslint-disable no-console -- CLI output */

/**
 * npm run check:services -- <settings file> [--email <address>] [--sms <+45 number>]
 *
 * Tries the file storage (R2), the mail server (SendPulse) and SMS (GatewayAPI) for real with the
 * settings of one file. Test files are removed again. Without --email it signs in to the mail server
 * only; an SMS costs money, so it is sent with --sms only. Never prints a password or key.
 */
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { email: { type: 'string' }, sms: { type: 'string' } },
});
const file = positionals[0] ?? '.env.launch.private';
const input = parseEnv(readFileSync(file, 'utf8'));
const parsed = serviceEnvSchema.safeParse(input);
if (!parsed.success) {
  for (const issue of parsed.error.issues) {
    console.error(`FAIL  ${issue.path.join('.')}: ${issue.message}`);
  }
  process.exit(1);
}
const env = parsed.data;

let failed = 0;
async function check(name: string, run: () => Promise<unknown>) {
  try {
    await run();
    console.log(`OK    ${name}`);
    return true;
  } catch (err) {
    failed++;
    const e = err as Error & { cause?: { message?: string } };
    console.log(`FAIL  ${name}: ${e.cause?.message ?? (e.message || e.name)}`);
    return false;
  }
}
const need = (ok: unknown, message: string) => {
  if (!ok) throw new Error(message);
};
const get = (url: string, init: RequestInit = {}) =>
  fetch(url, { ...init, signal: AbortSignal.timeout(15_000) });

async function checkStorage() {
  console.log('\nFiles');
  const required = ['S3_BUCKET', 'MEDIA_PUBLIC_BASE_URL'];
  if (isR2(env.S3_ENDPOINT) || !env.S3_BUCKET) {
    required.push('S3_ENDPOINT', 'S3_PUBLIC_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY');
  }
  const filled = await check('settings filled in', async () => {
    const empty = required.filter((key) => !env[key as keyof typeof env]);
    need(!empty.length, `missing ${empty.join(', ')}`);
    need(
      !isR2(env.S3_ENDPOINT) || env.S3_PUBLIC_BUCKET !== env.S3_BUCKET,
      'S3_BUCKET and S3_PUBLIC_BUCKET must be two different buckets',
    );
  });
  if (!filled) return;
  const storage = createObjectStorage(env);
  const id = randomUUID();
  const privateKey = `originals/check/${id}`;
  const publicKey = `public/check/${id}.txt`;
  const body = 'Restaurant DK storage check';
  const upload = await storage.presignUpload({
    key: privateKey,
    contentType: 'image/png',
    expiresSeconds: 300,
  });
  try {
    await check('an upload with a signed address', async () => {
      const res = await get(upload.url, { method: 'PUT', headers: upload.headers, body });
      need(res.ok, `HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    });
    await check('another file type is refused', async () => {
      const headers = { 'Content-Type': 'text/html' };
      const res = await get(upload.url, { method: 'PUT', headers, body });
      need(res.status === 403, `HTTP ${res.status}, expected 403`);
    });
    await check('the API can read the private bucket', async () => {
      need((await storage.get(privateKey)).toString() === body, 'other content came back');
    });
    await check('private files cannot be opened by the public', async () => {
      const res = await get(storage.publicUrl(privateKey));
      need(!res.ok, 'the private file is public: connect the domain to S3_PUBLIC_BUCKET only');
    });
    await check('the website may upload from the browser (CORS)', async () => {
      const origin = new URL(env.APP_PUBLIC_URL).origin;
      const res = await get(upload.url, {
        method: 'OPTIONS',
        headers: {
          Origin: origin,
          'Access-Control-Request-Method': 'PUT',
          'Access-Control-Request-Headers': 'content-type',
        },
      });
      const allowed = res.headers.get('access-control-allow-origin');
      need(
        res.ok && (allowed === origin || allowed === '*'),
        `put this in the CORS policy of the bucket ${env.S3_BUCKET}:\n` +
          JSON.stringify(uploadCorsRules([origin]), null, 2),
      );
    });
    await check('images open at MEDIA_PUBLIC_BASE_URL', async () => {
      await storage.put(publicKey, Buffer.from(body), 'text/plain', 'no-store');
      const res = await get(storage.publicUrl(publicKey));
      need(res.ok && (await res.text()) === body, `HTTP ${res.status} from the media domain`);
    });
  } finally {
    await check('files can be deleted', async () => {
      await storage.delete([privateKey, publicKey]);
      need(!(await storage.head(privateKey)), 'the test file is still there');
    });
  }
}

async function checkEmail() {
  console.log('\nEmail');
  const filled = await check('settings filled in', async () => {
    need(input.SMTP_HOST || input.SMTP_URL, 'missing SMTP_HOST, SMTP_USER and SMTP_PASSWORD');
    need(
      !env.SMTP_HOST || (env.SMTP_USER && env.SMTP_PASSWORD),
      'missing SMTP_USER or SMTP_PASSWORD',
    );
    need(input.EMAIL_FROM, 'missing EMAIL_FROM');
  });
  if (!filled) return;
  const mailer = createMailer(env);
  const server = env.SMTP_HOST ? `${env.SMTP_HOST}:${env.SMTP_PORT}` : 'SMTP_URL';
  if (!(await check(`sign in at ${server}`, () => mailer.verify()))) return;
  if (!values.email) return console.log('SKIP  test email (add --email you@example.dk)');
  await check(`test email from ${env.EMAIL_FROM}`, () =>
    mailer.send({
      to: values.email!,
      subject: 'Restaurant DK: testmail',
      text: 'Denne mail viser, at udsendelse af mail virker. Se også, at den ikke ligger i spam.',
    }),
  );
}

async function checkSms() {
  console.log('\nSMS');
  if (!values.sms) return console.log('SKIP  test SMS (add --sms +4512345678; it costs money)');
  await check(`test SMS from ${env.SMS_SENDER}`, async () => {
    need(env.GATEWAYAPI_TOKEN, 'missing GATEWAYAPI_TOKEN');
    const sms = new GatewayApiSmsProvider({
      token: env.GATEWAYAPI_TOKEN!,
      sender: env.SMS_SENDER,
      baseUrl: env.GATEWAYAPI_BASE_URL,
    });
    await sms.send({ to: values.sms!, text: 'Restaurant DK: SMS virker.' });
  });
}

console.log(`Checking the services of ${file}`);
await checkStorage();
await checkEmail();
await checkSms();
console.log(failed ? `\n${failed} check(s) failed.` : '\nAll checks passed.');
process.exit(failed ? 1 : 0);

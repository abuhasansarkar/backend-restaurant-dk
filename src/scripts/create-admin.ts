import 'dotenv/config';
import { parseArgs } from 'node:util';
import { hash } from '@node-rs/argon2';
import { authConfigFromEnv } from '../config/app-config.js';
import { createDb, createPool } from '../config/db.js';
import { loadEnv } from '../config/env.js';
import { ADMIN_ROLES, adminUsers, users, type AdminRole } from '../models/users.js';
import { normalizeEmail } from '../services/auth.service.js';
import { encrypt, randomToken } from '../utils/crypto.js';
import { checkPasswordPolicy } from '../utils/password-policy.js';
import { terminalQr } from '../utils/qr.js';
import { generateTotpSecret, otpauthUrl } from '../utils/totp.js';

/**
 * Creates a platform admin (there is deliberately no HTTP endpoint for this).
 *   npm run admin:create -- --email anna@example.dk --role super --first Anna --last Jensen
 * Password: ADMIN_PASSWORD env var, or a random one is generated and printed once.
 * Prints a QR code to scan with an authenticator app (TOTP is mandatory for admins in production).
 */
/* eslint-disable no-console -- CLI output */
const { values } = parseArgs({
  options: {
    email: { type: 'string' },
    role: { type: 'string', default: 'support' },
    first: { type: 'string', default: '' },
    last: { type: 'string', default: '' },
  },
});

if (!values.email) {
  console.error(
    'Usage: npm run admin:create -- --email <email> [--role super|support|sales] [--first X] [--last Y]',
  );
  process.exit(1);
}
if (!ADMIN_ROLES.includes(values.role as AdminRole)) {
  console.error(`--role must be one of: ${ADMIN_ROLES.join(', ')}`);
  process.exit(1);
}

const env = loadEnv();
const authConfig = authConfigFromEnv(env);
const email = normalizeEmail(values.email);
const generated = !process.env.ADMIN_PASSWORD;
const password = process.env.ADMIN_PASSWORD ?? randomToken(18);
const problem = checkPasswordPolicy(password, email);
if (problem) {
  console.error(`ADMIN_PASSWORD rejected: ${problem}`);
  process.exit(1);
}

const pool = createPool(env.DATABASE_URL, 1);
const db = createDb(pool);
const secret = generateTotpSecret();

try {
  await db.transaction(async (tx) => {
    const [user] = await tx
      .insert(users)
      .values({
        email,
        emailVerifiedAt: new Date(),
        passwordHash: await hash(password),
        firstName: values.first || null,
        lastName: values.last || null,
      })
      .returning({ id: users.id });
    await tx.insert(adminUsers).values({
      userId: user!.id,
      role: values.role as AdminRole,
      totpSecretEnc: encrypt(authConfig.encryptionKey, secret),
    });
  });

  console.log(`\nAdmin created: ${email} (role: ${values.role})`);
  if (generated) console.log(`Password (shown once): ${password}`);
  const url = otpauthUrl(secret, email);
  console.log(`\nScan this with an authenticator app (shown once):\n\n${terminalQr(url)}\n`);
  console.log(`Cannot scan it? Enter this key in the app: ${secret}\n${url}\n`);
} catch (err) {
  console.error('Could not create admin (does the email already exist?)', err);
  process.exitCode = 1;
} finally {
  await pool.end();
}

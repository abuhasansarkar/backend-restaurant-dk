import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { loadEnv } from '../../src/config/env.js';
import { createTokenService } from '../../src/services/token.service.js';
import { decrypt, encrypt, hmacSha256, numericCode, safeEqual } from '../../src/utils/crypto.js';
import { checkPasswordPolicy } from '../../src/utils/password-policy.js';
import { maskPhone, normalizePhone } from '../../src/utils/phone.js';
import {
  base32Decode,
  base32Encode,
  generateTotpSecret,
  timeStep,
  totpCode,
  verifyTotp,
} from '../../src/utils/totp.js';

describe('TOTP (RFC 6238)', () => {
  // RFC 6238 appendix B, SHA-1 secret "12345678901234567890"; we use the last 6 digits.
  const secret = base32Encode(Buffer.from('12345678901234567890', 'ascii'));
  const vectors: [number, string][] = [
    [59, '287082'],
    [1111111109, '081804'],
    [1234567890, '005924'],
    [2000000000, '279037'],
  ];

  it.each(vectors)('matches the RFC vector at T=%i', (seconds, expected) => {
    expect(totpCode(secret, timeStep(new Date(seconds * 1000)))).toBe(expected);
  });

  it('round-trips base32', () => {
    const bytes = randomBytes(20);
    expect(base32Decode(base32Encode(bytes)).equals(bytes)).toBe(true);
    expect(generateTotpSecret()).toMatch(/^[A-Z2-7]{32}$/);
  });

  it('accepts ±1 step of drift and returns the matched step', () => {
    const s = generateTotpSecret();
    const now = new Date();
    const step = timeStep(now);
    expect(verifyTotp(s, totpCode(s, step), now)).toBe(step);
    expect(verifyTotp(s, totpCode(s, step - 1), now)).toBe(step - 1);
    expect(verifyTotp(s, totpCode(s, step + 1), now)).toBe(step + 1);
    expect(verifyTotp(s, totpCode(s, step - 2), now)).toBeNull();
    expect(verifyTotp(s, 'abcdef', now)).toBeNull();
  });
});

describe('crypto helpers', () => {
  const key = randomBytes(32);

  it('encrypts and decrypts with AES-256-GCM', () => {
    const payload = encrypt(key, 'JBSWY3DPEHPK3PXP');
    expect(payload).not.toContain('JBSWY3DPEHPK3PXP');
    expect(decrypt(key, payload)).toBe('JBSWY3DPEHPK3PXP');
    expect(encrypt(key, 'same')).not.toBe(encrypt(key, 'same')); // random IV
  });

  it('rejects tampered ciphertext and the wrong key', () => {
    const payload = Buffer.from(encrypt(key, 'secret'), 'base64');
    payload[payload.length - 1]! ^= 1;
    expect(() => decrypt(key, payload.toString('base64'))).toThrow();
    expect(() => decrypt(randomBytes(32), encrypt(key, 'secret'))).toThrow();
  });

  it('makes numeric codes, keyed hashes and constant-time comparisons', () => {
    expect(numericCode(6)).toMatch(/^\d{6}$/);
    expect(hmacSha256(key, 'a')).toBe(hmacSha256(key, 'a'));
    expect(hmacSha256(key, 'a')).not.toBe(hmacSha256(randomBytes(32), 'a'));
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('abc', 'abcd')).toBe(false);
  });
});

describe('normalizePhone', () => {
  it.each([
    ['+45 20 12 34 56', '+4520123456'],
    ['20123456', '+4520123456'],
    ['0045 20123456', '+4520123456'],
    ['+46 70 123 45 67', '+46701234567'],
  ])('%s → %s', (input, expected) => {
    expect(normalizePhone(input)).toBe(expected);
  });

  it('rejects garbage, non-EU numbers and landlines', () => {
    expect(normalizePhone('hello')).toBeNull();
    expect(normalizePhone('123')).toBeNull();
    expect(normalizePhone('+1 202 555 0143')).toBeNull(); // US
    expect(normalizePhone('+46 8 123 456 78')).toBeNull(); // Stockholm landline
  });

  it('masks numbers for display', () => {
    expect(maskPhone('+4520123456')).toBe('+45 •• •• •• 56');
  });
});

describe('password policy', () => {
  it('enforces length, common passwords and email reuse', () => {
    expect(checkPasswordPolicy('short')).toBe('TOO_SHORT');
    expect(checkPasswordPolicy('x'.repeat(129))).toBe('TOO_LONG');
    expect(checkPasswordPolicy('Password123')).toBe('TOO_COMMON');
    expect(checkPasswordPolicy('aaaaaaaaaaaa')).toBe('TOO_COMMON');
    expect(checkPasswordPolicy('annajensen-2026!', 'annajensen@example.dk')).toBe('CONTAINS_EMAIL');
    expect(checkPasswordPolicy('correct horse battery', 'anna@example.dk')).toBeNull();
  });
});

describe('token service', () => {
  const tokens = createTokenService('unit-test-secret-that-is-long-enough-123');

  it('signs and verifies each token kind, and never mixes them up', async () => {
    const access = await tokens.signAccess({ userId: 'u1', sessionId: 's1', mfa: false });
    const challenge = await tokens.signMfaChallenge('u1');
    const guest = await tokens.signGuest({ phone: '+4520123456' });

    expect(await tokens.verifyAccess(access)).toMatchObject({ userId: 'u1', sessionId: 's1' });
    expect(await tokens.verifyMfaChallenge(challenge)).toBe('u1');
    expect(await tokens.verifyGuest(guest)).toMatchObject({ phone: '+4520123456' });

    expect(await tokens.verifyAccess(challenge)).toBeNull();
    expect(await tokens.verifyAccess(guest)).toBeNull();
    expect(await tokens.verifyMfaChallenge(access)).toBeNull();
    expect(await tokens.verifyGuest(access)).toBeNull();
  });

  it('rejects tokens signed with another secret', async () => {
    const other = createTokenService('another-secret-that-is-also-long-enough');
    const access = await other.signAccess({ userId: 'u1', sessionId: 's1', mfa: false });
    expect(await tokens.verifyAccess(access)).toBeNull();
  });
});

describe('auth environment', () => {
  const base = {
    DATABASE_URL: 'postgres://u:p@localhost:5432/db',
    REDIS_URL: 'redis://localhost:6379',
    JWT_ACCESS_SECRET: 'x'.repeat(40),
    DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  };

  it('treats empty boolean values as unset', () => {
    const env = loadEnv({ ...base, COOKIE_SECURE: '', HIBP_ENABLED: '', API_DOCS_ENABLED: '' });
    expect(env.COOKIE_SECURE).toBeUndefined();
    expect(env.HIBP_ENABLED).toBe(false);
    expect(env.API_DOCS_ENABLED).toBe(false);
  });

  it('rejects a short JWT secret and a wrong-sized encryption key', () => {
    expect(() => loadEnv({ ...base, JWT_ACCESS_SECRET: 'short' })).toThrow(/JWT_ACCESS_SECRET/);
    expect(() =>
      loadEnv({ ...base, DATA_ENCRYPTION_KEY: randomBytes(16).toString('base64') }),
    ).toThrow(/DATA_ENCRYPTION_KEY/);
  });

  it('refuses the console SMS provider and insecure cookies in production', () => {
    expect(() => loadEnv({ ...base, NODE_ENV: 'production' })).toThrow(/SMS_PROVIDER/);
    expect(() => loadEnv({ ...base, NODE_ENV: 'production', COOKIE_SECURE: 'false' })).toThrow(
      /COOKIE_SECURE/,
    );
  });
});

/**
 * Password rules (F02 §3): 10–128 characters, not a very common password, not derived from the email.
 * Breached-password checking (HIBP) happens separately in the auth service.
 */
export const PASSWORD_MIN_LENGTH = 10;
export const PASSWORD_MAX_LENGTH = 128;

// Small offline list of the most common passwords (incl. Danish favourites). HIBP covers the rest.
const COMMON = new Set([
  '1234567890',
  '0123456789',
  '12345678910',
  'qwertyuiop',
  'qwertzuiop',
  'asdfghjklæ',
  'password1',
  'password12',
  'password123',
  'passw0rd123',
  'iloveyou12',
  'adgangskode',
  'adgangskode1',
  'kodeord123',
  'sommer2026',
  'vinter2026',
  'efteraar2026',
  'foraar2026',
  'danmark123',
  'danmark1234',
  'kobenhavn1',
  'københavn1',
  'aarhus1234',
  'odense1234',
  'aalborg123',
  'restaurant1',
  'pizza12345',
  '1111111111',
  '0000000000',
  'abcdefghij',
  'abc1234567',
  'qwerty1234',
  'qwerty12345',
  'letmein123',
  'welcome123',
  'velkommen1',
  'velkommen123',
]);

export type PasswordProblem = 'TOO_SHORT' | 'TOO_LONG' | 'TOO_COMMON' | 'CONTAINS_EMAIL';

export function checkPasswordPolicy(
  password: string,
  email?: string | null,
): PasswordProblem | null {
  if (password.length < PASSWORD_MIN_LENGTH) return 'TOO_SHORT';
  if (password.length > PASSWORD_MAX_LENGTH) return 'TOO_LONG';
  const lower = password.toLowerCase();
  if (COMMON.has(lower) || /^(.)\1+$/.test(password)) return 'TOO_COMMON';
  const local = email?.split('@')[0]?.toLowerCase();
  if (local && local.length >= 4 && lower.includes(local)) return 'CONTAINS_EMAIL';
  return null;
}

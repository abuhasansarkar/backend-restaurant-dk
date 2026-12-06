import { parsePhoneNumberFromString } from 'libphonenumber-js/max';

/** EU/EEA countries we accept customer phone numbers from (Danish numbers are the default). */
const ALLOWED_COUNTRIES = new Set([
  'DK',
  'SE',
  'NO',
  'DE',
  'FI',
  'IS',
  'NL',
  'BE',
  'FR',
  'PL',
  'GB',
  'ES',
  'IT',
  'AT',
  'IE',
  'PT',
  'LT',
  'LV',
  'EE',
  'CZ',
  'SK',
  'HU',
  'RO',
  'BG',
  'HR',
  'SI',
  'GR',
  'CY',
  'MT',
  'LU',
]);

/**
 * Normalises a phone number to E.164. Numbers without a country code are treated as Danish
 * ("12 34 56 78" → "+4512345678"). Returns null for invalid, non-mobile-capable or non-EU numbers.
 */
export function normalizePhone(input: string): string | null {
  const parsed = parsePhoneNumberFromString(input.trim(), 'DK');
  if (!parsed || !parsed.isValid() || !parsed.country || !ALLOWED_COUNTRIES.has(parsed.country)) {
    return null;
  }
  const type = parsed.getType();
  // We send SMS codes, so landlines are not useful. Unknown types are allowed (some DK ranges).
  if (type === 'FIXED_LINE') return null;
  return parsed.number;
}

/** "+4512345678" → "+45 •• •• •• 78" (for display to restaurants after an order, F22). */
export function maskPhone(e164: string): string {
  return `${e164.slice(0, 3)} •• •• •• ${e164.slice(-2)}`;
}

/** Business phone numbers (landlines allowed), Danish by default. Returns E.164 or null. */
export function normalizeBusinessPhone(input: string): string | null {
  const parsed = parsePhoneNumberFromString(input.trim(), 'DK');
  if (!parsed || !parsed.isValid() || !parsed.country || !ALLOWED_COUNTRIES.has(parsed.country)) {
    return null;
  }
  return parsed.number;
}

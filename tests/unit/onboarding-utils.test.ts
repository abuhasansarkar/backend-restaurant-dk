import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { loadEnv } from '../../src/config/env.js';
import { parseCsv } from '../../src/utils/csv.js';
import { normalizeCvr } from '../../src/utils/cvr.js';
import { normalizeBusinessPhone } from '../../src/utils/phone.js';
import { slugify } from '../../src/utils/slug.js';

describe('normalizeCvr (modulus 11)', () => {
  it('accepts valid CVR numbers, with or without spaces', () => {
    expect(normalizeCvr('25313763')).toBe('25313763');
    expect(normalizeCvr('2531 3763')).toBe('25313763');
    expect(normalizeCvr('10000009')).toBe('10000009');
  });

  it('rejects wrong length, leading zero and a failing check digit', () => {
    expect(normalizeCvr('12345678')).toBeNull();
    expect(normalizeCvr('1234567')).toBeNull();
    expect(normalizeCvr('02531376')).toBeNull();
    expect(normalizeCvr('2531376a')).toBeNull();
  });
});

describe('slugify', () => {
  it('transliterates Danish letters and cleans punctuation', () => {
    expect(slugify('Pizzeria Ålborg & Søn')).toBe('pizzeria-aalborg-soen');
    expect(slugify('  Café Æblehaven!! ')).toBe('cafe-aeblehaven');
    expect(slugify('!!!')).toBe('restaurant');
    expect(slugify('x'.repeat(100))).toHaveLength(60);
  });
});

describe('parseCsv', () => {
  it('handles quotes, escaped quotes, newlines in quotes, CRLF and a BOM', () => {
    const csv = '﻿a,b,c\r\n"1,5","say ""hi""","multi\nline"\r\n\r\nx,,z\n';
    expect(parseCsv(csv)).toEqual([
      ['a', 'b', 'c'],
      ['1,5', 'say "hi"', 'multi\nline'],
      ['x', '', 'z'],
    ]);
  });

  it('detects semicolon-separated files (Danish Excel)', () => {
    expect(parseCsv('serial_no;invoice_no\nA1;"B;2"')).toEqual([
      ['serial_no', 'invoice_no'],
      ['A1', 'B;2'],
    ]);
  });
});

describe('normalizeBusinessPhone', () => {
  it('accepts landlines and mobiles, Danish by default', () => {
    expect(normalizeBusinessPhone('86 12 34 56')).toBe('+4586123456');
    expect(normalizeBusinessPhone('+45 20 12 34 56')).toBe('+4520123456');
    expect(normalizeBusinessPhone('000000')).toBeNull();
  });
});

describe('onboarding environment', () => {
  it('refuses the fake CVR provider in production', () => {
    const base = {
      NODE_ENV: 'production',
      DATABASE_URL: 'postgres://u:p@localhost:5432/db',
      REDIS_URL: 'redis://localhost:6379',
      JWT_ACCESS_SECRET: 'x'.repeat(40),
      DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    };
    expect(() => loadEnv({ ...base, CVR_PROVIDER: 'fake' })).toThrow(/CVR_PROVIDER/);
    expect(() => loadEnv({ ...base, CVR_PROVIDER: 'manual' })).not.toThrow(/CVR_PROVIDER/);
  });
});

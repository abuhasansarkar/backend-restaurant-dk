import { describe, expect, it } from 'vitest';
import {
  decodeAuditCursor,
  diff,
  encodeAuditCursor,
  redact,
} from '../../src/services/audit.service.js';

describe('audit redaction and diff', () => {
  it('redacts sensitive keys at any depth and serialises dates', () => {
    expect(
      redact({
        name: 'Pizza',
        password: 'x',
        nested: { totpSecretEnc: 'y', bankAccount: '1234', list: [{ refreshToken: 'z', ok: 1 }] },
        at: new Date('2026-12-06T10:00:00Z'),
      }),
    ).toEqual({
      name: 'Pizza',
      password: '[REDACTED]',
      nested: {
        totpSecretEnc: '[REDACTED]',
        bankAccount: '[REDACTED]',
        list: [{ refreshToken: '[REDACTED]', ok: 1 }],
      },
      at: '2026-12-06T10:00:00.000Z',
    });
  });

  it('keeps only changed keys, including added and removed ones', () => {
    expect(diff({ a: 1, b: 2, c: [1, 2] }, { a: 1, b: 3, c: [1, 2], d: 'new' })).toEqual({
      before: { b: 2, d: null },
      after: { b: 3, d: 'new' },
    });
    expect(diff(null, { a: 1 })).toEqual({ before: null, after: { a: 1 } });
  });
});

describe('audit cursor', () => {
  it('round-trips and rejects garbage', () => {
    const row = {
      createdAt: new Date('2026-12-06T10:00:00.123Z'),
      id: '01900000-0000-7000-8000-000000000001',
    };
    expect(decodeAuditCursor(encodeAuditCursor(row))).toEqual(row);
    expect(decodeAuditCursor('garbage')).toBeNull();
  });
});

import { describe, expect, it } from 'vitest';
import { assertOre, formatOre, krToOre } from '../../src/utils/money.js';
import { toCopenhagenParts } from '../../src/utils/time.js';

const normalizeSpaces = (s: string) => s.replace(/\s/g, ' ');

describe('money', () => {
  it('formats øre as Danish kroner', () => {
    expect(normalizeSpaces(formatOre(8950))).toBe('89,50 kr.');
    expect(normalizeSpaces(formatOre(0))).toBe('0,00 kr.');
    expect(normalizeSpaces(formatOre(123456))).toBe('1.234,56 kr.');
  });

  it('converts kroner to øre without float errors', () => {
    expect(krToOre(89.5)).toBe(8950);
    expect(krToOre(0.1 + 0.2)).toBe(30);
  });

  it('rejects non-integer øre', () => {
    expect(() => assertOre(10.5)).toThrow(TypeError);
    expect(assertOre(100)).toBe(100);
  });
});

describe('toCopenhagenParts', () => {
  it('uses CET in winter (UTC+1)', () => {
    const p = toCopenhagenParts(new Date('2026-12-06T11:30:00Z'));
    expect(p).toMatchObject({ date: '2026-12-06', time: '12:30', isoWeekday: 7 });
  });

  it('uses CEST in summer (UTC+2)', () => {
    const p = toCopenhagenParts(new Date('2026-07-01T20:15:00Z'));
    expect(p).toMatchObject({ date: '2026-07-01', time: '22:15', isoWeekday: 3 });
  });

  it('handles the spring-forward DST change (last Sunday of March)', () => {
    // 2026-03-29 01:00 UTC = 03:00 CEST; local 02:00-03:00 does not exist
    expect(toCopenhagenParts(new Date('2026-03-29T00:59:00Z')).time).toBe('01:59');
    expect(toCopenhagenParts(new Date('2026-03-29T01:00:00Z')).time).toBe('03:00');
  });

  it('handles the fall-back DST change (last Sunday of October)', () => {
    // 2026-10-25 local 02:30 occurs twice
    expect(toCopenhagenParts(new Date('2026-10-25T00:30:00Z')).time).toBe('02:30');
    expect(toCopenhagenParts(new Date('2026-10-25T01:30:00Z')).time).toBe('02:30');
  });

  it('crosses midnight into the next local day', () => {
    const p = toCopenhagenParts(new Date('2026-12-31T23:30:00Z'));
    expect(p).toMatchObject({ date: '2027-01-01', time: '00:30', isoWeekday: 5 });
  });
});

import { describe, expect, it } from 'vitest';
import { encode } from 'uqr';
import { terminalQr } from '../../src/utils/qr.js';
import { otpauthUrl } from '../../src/utils/totp.js';

describe('terminalQr', () => {
  it('draws every module, light on dark-safe colours, with a quiet zone', () => {
    const url = otpauthUrl('JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP', 'anna@example.dk');
    const qr = encode(url, { border: 4 });
    const lines = terminalQr(url).split('\n');
    expect(lines).toHaveLength(Math.ceil(qr.size / 2));

    // Block characters are light modules, so the drawing must give back the same code.
    const drawn = lines.flatMap((line) => {
      expect(line.startsWith('\x1b[97;40m') && line.endsWith('\x1b[0m')).toBe(true);
      const chars = [...line.slice('\x1b[97;40m'.length, -'\x1b[0m'.length)];
      return [chars.map((c) => c === '▄' || c === ' '), chars.map((c) => c === '▀' || c === ' ')];
    });
    expect(drawn.slice(0, qr.size)).toEqual(qr.data);
    expect(qr.data.slice(0, 4).flat()).not.toContain(true);
  });
});

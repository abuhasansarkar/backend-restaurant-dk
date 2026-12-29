import { renderUnicodeCompact } from 'uqr';

/**
 * A QR code for the terminal, made locally (the text may be a secret, never send it to a QR site).
 * The colours are set explicitly, so it scans in dark and light terminals alike.
 */
export function terminalQr(text: string): string {
  return renderUnicodeCompact(text, { border: 4 })
    .split('\n')
    .map((line) => `\x1b[97;40m${line}\x1b[0m`)
    .join('\n');
}

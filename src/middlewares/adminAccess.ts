import type { RequestHandler } from 'express';
import { AppError } from '../utils/errors.js';

const ipv4ToInt = (ip: string) => {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) {
    return null;
  }
  return ((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0;
};

/** Is `ip` one of the entries (exact IPs, or IPv4 CIDRs such as 10.0.0.0/8)? */
export function ipAllowed(ip: string | undefined, allowlist: readonly string[]): boolean {
  if (!ip) return false;
  const addr = ip.startsWith('::ffff:') ? ip.slice(7) : ip;
  return allowlist.some((entry) => {
    const [base, bits] = entry.split('/');
    if (bits === undefined) return base === addr;
    const a = ipv4ToInt(addr);
    const b = ipv4ToInt(base!);
    const n = Number(bits);
    if (a === null || b === null || !Number.isInteger(n) || n < 0 || n > 32) return false;
    const mask = n === 0 ? 0 : (~0 << (32 - n)) >>> 0;
    return (a & mask) === (b & mask);
  });
}

/** F21 §8: the admin API only from listed networks (when a list is configured). */
export function adminIpAllowlist(allowlist: readonly string[] | undefined): RequestHandler {
  return (req, _res, next) => {
    if (!allowlist?.length || ipAllowed(req.ip, allowlist)) return next();
    next(new AppError('ADMIN_IP_NOT_ALLOWED', 403, 'The admin API is not available from here'));
  };
}

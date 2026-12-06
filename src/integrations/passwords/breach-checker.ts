import { createHash } from 'node:crypto';
import { logger } from '../../config/logger.js';

export interface PasswordBreachChecker {
  /** True if the password appears in known data breaches. */
  isBreached(password: string): Promise<boolean>;
}

/**
 * Have I Been Pwned range API (k-anonymity): only the first 5 hex characters of the SHA-1 hash leave
 * the server. Fails open (returns false) if the API is slow or unavailable.
 */
export class HibpBreachChecker implements PasswordBreachChecker {
  constructor(private readonly timeoutMs = 2_000) {}

  async isBreached(password: string): Promise<boolean> {
    const hash = createHash('sha1').update(password).digest('hex').toUpperCase();
    const prefix = hash.slice(0, 5);
    const suffix = hash.slice(5);
    try {
      const response = await fetch(`https://api.pwnedpasswords.com/range/${prefix}`, {
        headers: { 'Add-Padding': 'true', 'User-Agent': 'restaurant-dk-api' },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!response.ok) return false;
      const body = await response.text();
      return body.split('\n').some((line) => {
        const [candidate, count] = line.trim().split(':');
        return candidate === suffix && Number(count) > 0;
      });
    } catch (err) {
      logger.warn({ err }, 'Password breach check unavailable');
      return false;
    }
  }
}

export class NoopBreachChecker implements PasswordBreachChecker {
  async isBreached(): Promise<boolean> {
    return false;
  }
}

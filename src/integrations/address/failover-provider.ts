import { ADDRESS_BREAKER } from '../../config/address.js';
import { logger } from '../../config/logger.js';
import { AddressProviderUnavailableError, type AddressProvider } from './address-provider.js';

/**
 * Primary + fallback with a circuit breaker (F09 §7). A failing primary call is retried on the
 * fallback; after `failures` failures within `windowMs`, the primary is skipped for `openMs`.
 * State is per process (each API instance decides for itself).
 */
export class FailoverAddressProvider implements AddressProvider {
  readonly name: string;
  private failures: number[] = [];
  private openUntil = 0;

  constructor(
    private readonly primary: AddressProvider,
    private readonly fallback: AddressProvider,
    private readonly breaker: {
      failures: number;
      windowMs: number;
      openMs: number;
    } = ADDRESS_BREAKER,
    private readonly now: () => number = Date.now,
  ) {
    this.name = `${primary.name}+${fallback.name}`;
  }

  /** True while calls go straight to the fallback. */
  get open(): boolean {
    return this.now() < this.openUntil;
  }

  private async call<T>(fn: (p: AddressProvider) => Promise<T>): Promise<T> {
    if (!this.open) {
      try {
        return await fn(this.primary);
      } catch (err) {
        if (!(err instanceof AddressProviderUnavailableError)) throw err;
        this.recordFailure();
      }
    }
    return fn(this.fallback);
  }

  private recordFailure() {
    const now = this.now();
    this.failures = [...this.failures.filter((t) => now - t < this.breaker.windowMs), now];
    if (this.failures.length >= this.breaker.failures) {
      this.openUntil = now + this.breaker.openMs;
      this.failures = [];
      logger.warn(
        {
          primary: this.primary.name,
          fallback: this.fallback.name,
          seconds: this.breaker.openMs / 1000,
        },
        'Address provider circuit open: using the fallback',
      );
    }
  }

  autocomplete(...args: Parameters<AddressProvider['autocomplete']>) {
    return this.call((p) => p.autocomplete(...args));
  }
  resolve(id: string) {
    return this.call((p) => p.resolve(id));
  }
  reverse(...args: Parameters<AddressProvider['reverse']>) {
    return this.call((p) => p.reverse(...args));
  }
  postcodeArea(code: string) {
    return this.call((p) => p.postcodeArea(code));
  }
  listPostcodes() {
    return this.call((p) => p.listPostcodes());
  }
}

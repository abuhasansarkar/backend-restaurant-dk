import { CvrUnavailableError, type CvrCompany, type CvrProvider } from './cvr-provider.js';

export interface CvrApiOptions {
  /**
   * cvrapi.dk asks every client to identify itself: "<product> - <contact e-mail or phone>".
   * Requests without a descriptive User-Agent are blocked.
   */
  userAgent: string;
  /** Paid subscription token; without one the free daily quota applies. */
  token?: string;
  baseUrl?: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

/** The fields of a cvrapi.dk answer that are used here. */
interface CvrApiCompany {
  vat?: number | string;
  name?: string;
  address?: string | null;
  zipcode?: string | number | null;
  city?: string | null;
  enddate?: string | null;
  creditbankrupt?: boolean | null;
  companydesc?: string | null;
  error?: string;
}

/**
 * CVR lookups through cvrapi.dk (a commercial front for the official register):
 * GET /api?search=<cvr>&country=dk. A company with an end date, or under bankruptcy, is `ceased`.
 * ⚠️ For high volume, switch to the official Virk "System-til-system" distribution (same interface).
 */
export class CvrApiProvider implements CvrProvider {
  readonly name = 'cvrapi';
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly opts: CvrApiOptions) {
    this.baseUrl = (opts.baseUrl ?? 'https://cvrapi.dk').replace(/\/+$/, '');
    this.fetchFn = opts.fetch ?? fetch;
  }

  async lookup(cvr: string): Promise<CvrCompany | null> {
    const url = new URL(`${this.baseUrl}/api`);
    url.searchParams.set('search', cvr);
    url.searchParams.set('country', 'dk');
    if (this.opts.token) url.searchParams.set('token', this.opts.token);

    let res: Response;
    try {
      res = await this.fetchFn(url, {
        headers: { 'User-Agent': this.opts.userAgent, Accept: 'application/json' },
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 5_000),
      });
    } catch (err) {
      throw new CvrUnavailableError(`CVR lookup failed (${(err as Error).name})`);
    }
    let body: CvrApiCompany;
    try {
      body = (await res.json()) as CvrApiCompany;
    } catch {
      throw new CvrUnavailableError(`CVR lookup answered HTTP ${res.status} without JSON`);
    }
    if (res.status === 404 || body.error === 'NOT_FOUND') return null;
    if (!res.ok || body.error) {
      // QUOTA_EXCEEDED, BANNED, INVALID_UA, INTERNAL_ERROR …: onboarding continues as unverified.
      throw new CvrUnavailableError(`CVR lookup error: ${body.error ?? `HTTP ${res.status}`}`);
    }
    // A search can match a company by name; only an exact CVR counts.
    if (String(body.vat ?? '') !== cvr) return null;
    return {
      cvr,
      name: body.name ?? '',
      address: {
        street: body.address ?? '',
        postcode: body.zipcode != null ? String(body.zipcode) : '',
        city: body.city ?? '',
      },
      status: body.enddate || body.creditbankrupt ? 'ceased' : 'active',
      ...(body.companydesc ? { companyType: body.companydesc } : {}),
    };
  }
}

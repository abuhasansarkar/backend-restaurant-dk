/** Company data from the Danish Central Business Register (CVR). */
export interface CvrCompany {
  cvr: string;
  name: string;
  address: { street: string; postcode: string; city: string };
  /** `ceased` covers dissolved, bankrupt and closed companies: they cannot apply (F05 §3). */
  status: 'active' | 'ceased';
  /** e.g. ApS, A/S, Enkeltmandsvirksomhed. Sole proprietorships carry a personal name. */
  companyType?: string;
}

/** The register could not be reached; onboarding continues as "unverified" (F05 §9). */
export class CvrUnavailableError extends Error {
  constructor(message = 'CVR register unavailable') {
    super(message);
    this.name = 'CvrUnavailableError';
  }
}

/**
 * Adapter interface. Production uses `virk` (the official register); `cvrapi` is a commercial
 * alternative and `manual` runs without a data source. Applicants can always type their details.
 */
export interface CvrProvider {
  readonly name: string;
  /** null = no company with this CVR. Throws CvrUnavailableError when the source is down. */
  lookup(cvr: string): Promise<CvrCompany | null>;
}

/** No data source: every lookup is "unavailable", so applicants type the details and an admin verifies. */
export class ManualCvrProvider implements CvrProvider {
  readonly name = 'manual';
  async lookup(): Promise<CvrCompany | null> {
    throw new CvrUnavailableError('No CVR data source configured (manual verification)');
  }
}

/**
 * Fixed CVRs with special behaviour in the fake provider (development and tests).
 * Every CVR starting with "99" also behaves as "register unavailable".
 */
export const FAKE_CVR = {
  ceased: '10000017',
  notFound: '10000025',
  unavailable: '10000033',
} as const;

/** Development/test provider: any other valid CVR is an active test company. Refused in production. */
export class FakeCvrProvider implements CvrProvider {
  readonly name = 'fake';
  async lookup(cvr: string): Promise<CvrCompany | null> {
    if (cvr === FAKE_CVR.notFound) return null;
    if (cvr === FAKE_CVR.unavailable || cvr.startsWith('99')) throw new CvrUnavailableError();
    return {
      cvr,
      name: `Testvirksomhed ${cvr} ApS`,
      address: { street: 'Testvej 1', postcode: '8000', city: 'Aarhus C' },
      status: cvr === FAKE_CVR.ceased ? 'ceased' : 'active',
      companyType: 'ApS',
    };
  }
}

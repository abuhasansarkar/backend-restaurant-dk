import { CvrUnavailableError, type CvrCompany, type CvrProvider } from './cvr-provider.js';

export const VIRK_DEFAULT_BASE_URL = 'http://distribution.virk.dk';

export interface VirkCvrOptions {
  /** Username and password from Erhvervsstyrelsen ("System-til-system adgang til CVR-data"). */
  user: string;
  password: string;
  /**
   * The service answers on plain HTTP only (checked 2026-12-11: HTTPS times out), so the Basic
   * credentials travel unencrypted. They grant read access to public register data only.
   */
  baseUrl?: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

interface Period {
  gyldigFra?: string | null;
  gyldigTil?: string | null;
}

/** The fields of a `Vrvirksomhed` document that are used here. */
interface VirkCompany {
  cvrNummer?: number;
  livsforloeb?: { periode?: Period }[];
  virksomhedMetadata?: {
    sammensatStatus?: string | null;
    nyesteNavn?: { navn?: string | null } | null;
    nyesteVirksomhedsform?: {
      kortBeskrivelse?: string | null;
      langBeskrivelse?: string | null;
    } | null;
    nyesteBeliggenhedsadresse?: {
      vejnavn?: string | null;
      husnummerFra?: number | null;
      husnummerTil?: number | null;
      bogstavFra?: string | null;
      bogstavTil?: string | null;
      etage?: string | null;
      sidedoer?: string | null;
      conavn?: string | null;
      postboks?: number | string | null;
      postnummer?: number | null;
      postdistrikt?: string | null;
      fritekst?: string | null;
    } | null;
  };
}

interface SearchAnswer {
  hits?: { hits?: { _source?: { Vrvirksomhed?: VirkCompany } }[] };
}

/** Statuses of a trading company. Anything else (Ophørt, UNDER KONKURS, TVANGSOPLØST …) is ceased. */
const ACTIVE_STATUSES = new Set(['NORMAL', 'AKTIV']);

/** "Novo Alle 1", "Vestergade 12A-14, 2. tv", "c/o Jensen, Vestergade 1", "Postboks 100". */
export function virkStreet(
  a: NonNullable<VirkCompany['virksomhedMetadata']>['nyesteBeliggenhedsadresse'],
) {
  if (!a) return '';
  if (!a.vejnavn) {
    if (a.postboks) return `Postboks ${a.postboks}`;
    return a.fritekst?.trim() ?? '';
  }
  let number = a.husnummerFra != null ? `${a.husnummerFra}${a.bogstavFra ?? ''}` : '';
  if (a.husnummerTil != null) number += `-${a.husnummerTil}${a.bogstavTil ?? ''}`;
  let street = [a.vejnavn, number].filter(Boolean).join(' ');
  const unit = [a.etage ? `${a.etage}.` : '', a.sidedoer ?? ''].filter(Boolean).join(' ');
  if (unit) street += `, ${unit}`;
  return a.conavn ? `c/o ${a.conavn}, ${street}` : street;
}

/**
 * CVR lookups in the official register of the Danish Business Authority (Erhvervsstyrelsen):
 * the Elasticsearch index `cvr-permanent/virksomhed`, Basic auth. One exact `cvrNummer` term query.
 * Active = status NORMAL/Aktiv and an open lifetime period; everything else is `ceased`.
 */
export class VirkCvrProvider implements CvrProvider {
  readonly name = 'virk';
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly authorization: string;

  constructor(private readonly opts: VirkCvrOptions) {
    this.baseUrl = (opts.baseUrl ?? VIRK_DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.fetchFn = opts.fetch ?? fetch;
    this.authorization = `Basic ${Buffer.from(`${opts.user}:${opts.password}`).toString('base64')}`;
  }

  async lookup(cvr: string): Promise<CvrCompany | null> {
    let res: Response;
    try {
      res = await this.fetchFn(`${this.baseUrl}/cvr-permanent/virksomhed/_search`, {
        method: 'POST',
        headers: {
          Authorization: this.authorization,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          query: { term: { 'Vrvirksomhed.cvrNummer': Number(cvr) } },
          _source: [
            'Vrvirksomhed.cvrNummer',
            'Vrvirksomhed.livsforloeb',
            'Vrvirksomhed.virksomhedMetadata',
          ],
          size: 1,
        }),
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 5_000),
      });
    } catch (err) {
      throw new CvrUnavailableError(`CVR lookup failed (${(err as Error).name})`);
    }
    if (!res.ok) {
      // 401/403: wrong or revoked credentials; 429/5xx: the register is busy or down.
      throw new CvrUnavailableError(`CVR lookup answered HTTP ${res.status}`);
    }
    let body: SearchAnswer;
    try {
      body = (await res.json()) as SearchAnswer;
    } catch {
      throw new CvrUnavailableError('CVR lookup answered without JSON');
    }
    const company = body.hits?.hits?.[0]?._source?.Vrvirksomhed;
    if (!company || String(company.cvrNummer ?? '') !== cvr) return null;

    const meta = company.virksomhedMetadata ?? {};
    const address = meta.nyesteBeliggenhedsadresse;
    const periods = company.livsforloeb ?? [];
    const open = periods.length === 0 || periods.some((p) => !p.periode?.gyldigTil);
    const status = (meta.sammensatStatus ?? '').trim().toUpperCase();
    const form = meta.nyesteVirksomhedsform;
    const companyType = form?.langBeskrivelse ?? form?.kortBeskrivelse;
    return {
      cvr,
      name: meta.nyesteNavn?.navn ?? '',
      address: {
        street: virkStreet(address),
        postcode: address?.postnummer != null ? String(address.postnummer) : '',
        city: address?.postdistrikt ?? '',
      },
      status: open && ACTIVE_STATUSES.has(status) ? 'active' : 'ceased',
      ...(companyType ? { companyType } : {}),
    };
  }
}

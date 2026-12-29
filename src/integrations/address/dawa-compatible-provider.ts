import { ADDRESS_HTTP_TIMEOUT_MS } from '../../config/address.js';
import type { GeoPoint } from '../../models/columns.js';
import {
  AddressProviderUnavailableError,
  addressLine,
  type AddressProvider,
  type AddressSuggestion,
  type DkAddress,
  type Postcode,
} from './address-provider.js';

/**
 * Any service speaking the DAWA API format (Danmarks Adressers Web API, closed 1 Oct 2026).
 * Several replacement services keep this format, so only the base URL and key change.
 * Endpoints used: /adgangsadresser/autocomplete, /adgangsadresser/{id}, /adgangsadresser/reverse,
 * /postnumre. Verified live on 2026-12-11 against DanskAdresseAPI
 * (`https://api.danskadresseapi.dk/dawa`, `Authorization: Bearer <live key>`): same field names,
 * DAR UUIDs, WGS84 x/y; unknown or malformed ids answer 404; points outside its bounds answer 400.
 */
/** Homes looked at to find the middle of a postcode: page 1 and others far apart, as neighbours come together. */
const AREA_SAMPLE = { more: [15, 50], size: 200 };

const median = (values: number[]) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)]!;

export interface DawaCompatibleOptions {
  baseUrl: string;
  apiKey?: string;
  /** Header for the key; "Authorization" sends `Bearer <key>`. */
  apiKeyHeader?: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

/** DAWA "mini" structure of an access address. */
interface DawaMini {
  id: string;
  vejnavn?: string;
  adresseringsvejnavn?: string;
  husnr: string;
  postnr: string;
  postnrnavn: string;
  kommunekode?: string | null;
  x: number;
  y: number;
}

interface DawaAutocompleteHit {
  tekst?: string;
  adgangsadresse: {
    id: string;
    vejnavn: string;
    husnr: string;
    postnr: string;
    postnrnavn: string;
    x?: number;
    y?: number;
  };
}

interface DawaPostnummer {
  nr: string;
  navn: string;
  kommuner?: { kode: string }[];
}

const toAddress = (m: DawaMini): DkAddress => ({
  id: m.id,
  street: m.vejnavn ?? m.adresseringsvejnavn ?? '',
  houseNo: m.husnr,
  postcode: m.postnr,
  city: m.postnrnavn,
  municipalityCode: m.kommunekode ?? null,
  // DAWA returns WGS84 (srid 4326) by default: x = longitude, y = latitude.
  location: { lat: m.y, lng: m.x },
});

export class DawaCompatibleProvider implements AddressProvider {
  readonly name: string;
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;

  constructor(
    private readonly opts: DawaCompatibleOptions,
    name = 'dawa-compatible',
  ) {
    this.name = name;
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.fetchFn = opts.fetch ?? fetch;
  }

  /** GET JSON; 404 → null; network errors, timeouts and 5xx → unavailable. */
  private async get<T>(
    path: string,
    query: Record<string, string | undefined> = {},
    { nullOn400 = false } = {},
  ): Promise<T | null> {
    const url = new URL(this.baseUrl + path);
    for (const [k, v] of Object.entries(query)) if (v !== undefined) url.searchParams.set(k, v);
    const headers: Record<string, string> = { accept: 'application/json' };
    if (this.opts.apiKey) {
      const header = this.opts.apiKeyHeader ?? 'Authorization';
      headers[header] =
        header.toLowerCase() === 'authorization' ? `Bearer ${this.opts.apiKey}` : this.opts.apiKey;
    }
    let res: Response;
    try {
      res = await this.fetchFn(url, {
        headers,
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? ADDRESS_HTTP_TIMEOUT_MS),
      });
    } catch (err) {
      throw new AddressProviderUnavailableError(`${this.name}: ${(err as Error).message}`);
    }
    if (res.status === 404) return null;
    // A position the service does not cover (outside its bounds) is "no address", not an outage.
    if (res.status === 400 && nullOn400) return null;
    if (!res.ok) {
      // Other 4xx are a configuration problem (key, URL, plan); treat them as an outage too.
      const hint =
        res.status === 401 || res.status === 403
          ? ' (check ADDRESS_API_KEY)'
          : res.status === 429
            ? ` (rate limited, retry after ${res.headers.get('retry-after') ?? '?'} s)`
            : '';
      throw new AddressProviderUnavailableError(`${this.name}: HTTP ${res.status}${hint}`);
    }
    try {
      return (await res.json()) as T;
    } catch {
      throw new AddressProviderUnavailableError(`${this.name}: invalid JSON`);
    }
  }

  async autocomplete(q: string, opts: { postcode?: string; limit: number }) {
    const hits =
      (await this.get<DawaAutocompleteHit[]>('/adgangsadresser/autocomplete', {
        q,
        postnr: opts.postcode,
        per_side: String(opts.limit),
      })) ?? [];
    return hits.slice(0, opts.limit).map((h): AddressSuggestion => {
      const a = h.adgangsadresse;
      return {
        id: a.id,
        text:
          h.tekst ??
          addressLine({
            street: a.vejnavn,
            houseNo: a.husnr,
            postcode: a.postnr,
            city: a.postnrnavn,
          }),
        postcode: a.postnr,
        city: a.postnrnavn,
        location:
          typeof a.x === 'number' && typeof a.y === 'number' ? { lat: a.y, lng: a.x } : null,
      };
    });
  }

  async resolve(id: string) {
    const m = await this.get<DawaMini>(`/adgangsadresser/${encodeURIComponent(id)}`, {
      struktur: 'mini',
    });
    return m ? toAddress(m) : null;
  }

  async reverse(point: GeoPoint) {
    const m = await this.get<DawaMini>(
      '/adgangsadresser/reverse',
      { x: String(point.lng), y: String(point.lat), struktur: 'mini' },
      { nullOn400: true },
    );
    return m ? toAddress(m) : null;
  }

  /**
   * The middle of the homes, not of the map: the service's own centre lies in the sea for coastal
   * postcodes and often far from the town (Helsingør: 4 % of homes within 3 km, against 96 %).
   */
  async postcodeArea(code: string) {
    const page = async (side: number) =>
      (await this.get<DawaMini[]>(
        '/adgangsadresser',
        { postnr: code, struktur: 'mini', per_side: String(AREA_SAMPLE.size), side: String(side) },
        { nullOn400: true },
      )) ?? [];
    const first = await page(1);
    // A full page means there are more homes.
    const more =
      first.length < AREA_SAMPLE.size ? [] : await Promise.all(AREA_SAMPLE.more.map(page));
    const homes = [first, ...more]
      .flat()
      .filter((a) => typeof a.x === 'number' && typeof a.y === 'number');
    if (!homes.length) return null;
    const lng = median(homes.map((a) => a.x));
    const lat = median(homes.map((a) => a.y));
    // One degree of longitude is about 0.56 degree of latitude here.
    const off = (a: DawaMini) => Math.hypot(a.y - lat, (a.x - lng) * 0.56);
    const home = homes.reduce((best, a) => (off(a) < off(best) ? a : best));
    return { postcode: code, city: home.postnrnavn, location: { lat: home.y, lng: home.x } };
  }

  async listPostcodes(): Promise<Postcode[]> {
    const list = (await this.get<DawaPostnummer[]>('/postnumre')) ?? [];
    return list.map((p) => ({
      code: p.nr,
      name: p.navn,
      municipalityCode: p.kommuner?.[0]?.kode ?? null,
    }));
  }
}

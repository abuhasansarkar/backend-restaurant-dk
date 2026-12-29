import { describe, expect, it, vi } from 'vitest';
import {
  AddressProviderUnavailableError,
  type AddressProvider,
} from '../../src/integrations/address/address-provider.js';
import { DawaCompatibleProvider } from '../../src/integrations/address/dawa-compatible-provider.js';
import { FailoverAddressProvider } from '../../src/integrations/address/failover-provider.js';
import { FakeAddressProvider } from '../../src/integrations/address/fake-address-provider.js';
import { redactUrl } from '../../src/middlewares/httpLogger.js';
import {
  formatDanishAddress,
  normalizeDoor,
  normalizeFloor,
  postcodeQuery,
  sanitizeAddressQuery,
} from '../../src/utils/address.js';
import { createSavedAddressBody, reverseQuery } from '../../src/validators/address.validators.js';

// Responses in the DAWA format (structure as documented for DAWA; values are examples).
const ID = '0a3f50a0-75eb-32b8-e044-0003ba298018';
const MINI = {
  id: ID,
  status: 1,
  vejnavn: 'Søndergade',
  adresseringsvejnavn: 'Søndergade',
  husnr: '1',
  supplerendebynavn: null,
  postnr: '8000',
  postnrnavn: 'Aarhus C',
  kommunekode: '0751',
  x: 10.2081,
  y: 56.155,
  betegnelse: 'Søndergade 1, 8000 Aarhus C',
};
const AUTOCOMPLETE = [
  {
    tekst: 'Søndergade 1, 8000 Aarhus C',
    adgangsadresse: {
      id: ID,
      vejnavn: 'Søndergade',
      husnr: '1',
      postnr: '8000',
      postnrnavn: 'Aarhus C',
      x: 10.2081,
      y: 56.155,
    },
  },
  {
    tekst: 'Søndergade 1, 7100 Vejle',
    adgangsadresse: {
      id: 'b1',
      vejnavn: 'Søndergade',
      husnr: '1',
      postnr: '7100',
      postnrnavn: 'Vejle',
    },
  },
];
const POSTNUMRE = [
  { nr: '8000', navn: 'Aarhus C', kommuner: [{ kode: '0751', navn: 'Aarhus' }] },
  { nr: '1050', navn: 'København K', kommuner: [] },
];

const respond = (status: number, body?: unknown) =>
  new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

function dawa(handler: (url: URL, init?: RequestInit) => Response | Promise<Response>, extra = {}) {
  const fetchMock = vi.fn((url: URL | string, init?: RequestInit) =>
    Promise.resolve(handler(new URL(String(url)), init)),
  );
  return {
    fetchMock,
    provider: new DawaCompatibleProvider({
      baseUrl: 'https://addresses.example.dk/',
      fetch: fetchMock as unknown as typeof fetch,
      ...extra,
    }),
  };
}

describe('DawaCompatibleProvider (contract)', () => {
  it('autocomplete maps suggestions and sends the filters', async () => {
    const { provider, fetchMock } = dawa(() => respond(200, AUTOCOMPLETE));
    const items = await provider.autocomplete('søndergade 1', { postcode: '8000', limit: 8 });
    const url = new URL(String(fetchMock.mock.calls[0]![0]));
    expect(url.pathname).toBe('/adgangsadresser/autocomplete');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      q: 'søndergade 1',
      postnr: '8000',
      per_side: '8',
    });
    expect(items).toEqual([
      {
        id: ID,
        text: 'Søndergade 1, 8000 Aarhus C',
        postcode: '8000',
        city: 'Aarhus C',
        location: { lat: 56.155, lng: 10.2081 },
      },
      {
        id: 'b1',
        text: 'Søndergade 1, 7100 Vejle',
        postcode: '7100',
        city: 'Vejle',
        location: null,
      },
    ]);
  });

  it('resolve and reverse use the mini structure (x = longitude, y = latitude)', async () => {
    const { provider, fetchMock } = dawa((url) =>
      url.pathname.endsWith('/missing')
        ? respond(404, { type: 'ResourceNotFoundError' })
        : respond(200, MINI),
    );
    const address = {
      id: ID,
      street: 'Søndergade',
      houseNo: '1',
      postcode: '8000',
      city: 'Aarhus C',
      municipalityCode: '0751',
      location: { lat: 56.155, lng: 10.2081 },
    };
    expect(await provider.resolve(ID)).toEqual(address);
    expect(new URL(String(fetchMock.mock.calls[0]![0])).search).toBe('?struktur=mini');
    expect(await provider.resolve('missing')).toBeNull();
    expect(await provider.reverse({ lat: 56.1551, lng: 10.2082 })).toEqual(address);
    const rev = new URL(String(fetchMock.mock.calls[2]![0]));
    expect(rev.pathname).toBe('/adgangsadresser/reverse');
    expect(Object.fromEntries(rev.searchParams)).toEqual({
      x: '10.2082',
      y: '56.1551',
      struktur: 'mini',
    });
  });

  it('postcodes', async () => {
    const { provider } = dawa(() => respond(200, POSTNUMRE));
    expect(await provider.listPostcodes()).toEqual([
      { code: '8000', name: 'Aarhus C', municipalityCode: '0751' },
      { code: '1050', name: 'København K', municipalityCode: null },
    ]);
  });

  it('postcodeArea: a home in the middle of the homes; none for a postcode without homes', async () => {
    const home = (x: number, y: number) => ({
      ...MINI,
      postnr: '3000',
      postnrnavn: 'Helsingør',
      x,
      y,
    });
    const town = Array.from({ length: 199 }, (_, i) => home(12.6, 56.03 + i / 10_000));
    const { provider, fetchMock } = dawa((url) => {
      if (url.searchParams.get('postnr') === '3790')
        return respond(200, [home(14.9, 55.2), home(14.91, 55.21), home(14.7, 55.0)]);
      if (url.searchParams.get('postnr') !== '3000') return respond(200, []);
      // Most homes are in town; one far out must not pull the middle away.
      return respond(200, url.searchParams.get('side') === '1' ? [...town, home(12.3, 55.9)] : []);
    });
    const area = await provider.postcodeArea('3000');
    expect(area).toMatchObject({ postcode: '3000', city: 'Helsingør' });
    expect(area!.location.lng).toBe(12.6);
    expect(area!.location.lat).toBeCloseTo(56.04, 3);
    const sides = () =>
      fetchMock.mock.calls.splice(0).map(([u]) => new URL(String(u)).searchParams.get('side'));
    expect(sides()).toEqual(['1', '15', '50']);
    // A small postcode is on one page.
    expect((await provider.postcodeArea('3790'))!.location).toEqual({ lat: 55.2, lng: 14.9 });
    expect(await provider.postcodeArea('0999')).toBeNull();
    expect(sides()).toEqual(['1', '1']);
  });

  it('outages (5xx, auth errors, network, timeout, bad JSON) are "unavailable"', async () => {
    for (const handler of [
      () => respond(503),
      () => respond(401),
      () => {
        throw new TypeError('fetch failed');
      },
      () => new Response('<html>', { status: 200 }),
    ]) {
      const { provider } = dawa(handler);
      await expect(provider.resolve(ID)).rejects.toBeInstanceOf(AddressProviderUnavailableError);
    }
    const slow = new DawaCompatibleProvider({
      baseUrl: 'https://addresses.example.dk',
      timeoutMs: 20,
      fetch: ((_u: URL, init?: RequestInit) =>
        new Promise((_res, reject) =>
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
        )) as typeof fetch,
    });
    await expect(slow.resolve(ID)).rejects.toBeInstanceOf(AddressProviderUnavailableError);
  });

  it('a reverse position outside the service bounds (400) is "no address"; elsewhere 400 is an outage', async () => {
    const outOfBounds = () => respond(400, { type: 'QueryParameterFormatError' });
    const { provider } = dawa(outOfBounds);
    expect(await provider.reverse({ lat: 10, lng: -30 })).toBeNull();
    await expect(provider.resolve(ID)).rejects.toBeInstanceOf(AddressProviderUnavailableError);
    // Wrong key and rate limits name the cause in the error (it is logged).
    await expect(dawa(() => respond(401)).provider.resolve(ID)).rejects.toThrow(
      'HTTP 401 (check ADDRESS_API_KEY)',
    );
    const limited = dawa(
      () => new Response('{}', { status: 429, headers: { 'retry-after': '2' } }),
    ).provider;
    await expect(limited.resolve(ID)).rejects.toThrow('rate limited, retry after 2 s');
  });

  it('sends the API key', async () => {
    const bearer = dawa(() => respond(200, MINI), { apiKey: 'k1' });
    await bearer.provider.resolve(ID);
    expect(
      (bearer.fetchMock.mock.calls[0]![1]!.headers as Record<string, string>).Authorization,
    ).toBe('Bearer k1');
    const custom = dawa(() => respond(200, MINI), { apiKey: 'k2', apiKeyHeader: 'x-api-key' });
    await custom.provider.resolve(ID);
    expect(
      (custom.fetchMock.mock.calls[0]![1]!.headers as Record<string, string>)['x-api-key'],
    ).toBe('k2');
  });
});

describe('FailoverAddressProvider (circuit breaker)', () => {
  const setup = () => {
    let now = 1_000_000;
    const primary = new FakeAddressProvider();
    const fallback = new FakeAddressProvider();
    const p = new FailoverAddressProvider(
      primary,
      fallback,
      { failures: 5, windowMs: 30_000, openMs: 60_000 },
      () => now,
    );
    return { p, primary, fallback, tick: (ms: number) => (now += ms) };
  };

  it('uses the primary while it works; a failing call is answered by the fallback', async () => {
    const { p, primary, fallback } = setup();
    expect(await p.resolve('x')).toBeNull();
    expect([primary.calls, fallback.calls]).toEqual([1, 0]);
    primary.failing = true;
    expect(await p.listPostcodes()).toHaveLength(27);
    expect([primary.calls, fallback.calls]).toEqual([2, 1]);
  });

  it('opens after 5 failures in 30 s, skips the primary for 60 s, then tries it again', async () => {
    const { p, primary, fallback, tick } = setup();
    primary.failing = true;
    for (let i = 0; i < 4; i++) await p.resolve('x');
    expect(p.open).toBe(false);
    await p.resolve('x');
    expect(p.open).toBe(true);
    const before = primary.calls;
    await p.resolve('x');
    expect(primary.calls).toBe(before); // straight to the fallback
    tick(60_001);
    expect(p.open).toBe(false);
    primary.failing = false;
    await p.resolve('x');
    expect(primary.calls).toBe(before + 1);
    expect(fallback.calls).toBe(6);
  });

  it('failures spread over more than 30 s do not open it; other errors are not swallowed', async () => {
    const { p, primary, tick } = setup();
    primary.failing = true;
    for (let i = 0; i < 6; i++) {
      await p.resolve('x');
      tick(10_000);
    }
    expect(p.open).toBe(false);
    const broken = {
      name: 'broken',
      resolve: () => Promise.reject(new Error('bug')),
    } as unknown as AddressProvider;
    await expect(
      new FailoverAddressProvider(broken, new FakeAddressProvider()).resolve('x'),
    ).rejects.toThrow('bug');
  });
});

describe('address rules', () => {
  it('knows a postcode from a street', () => {
    expect(postcodeQuery('2200')).toEqual({ code: '2200', city: '' });
    expect(postcodeQuery('2200, København N')).toEqual({ code: '2200', city: 'København N' });
    for (const q of ['220', '22000', 'Nørrebrogade 2200', '2200 Nørrebrogade 10', 'København']) {
      expect(postcodeQuery(q), q).toBeNull();
    }
  });

  it('sanitises search text', () => {
    expect(sanitizeAddressQuery('  Søndergade\t1 <script>  ')).toBe('Søndergade 1 script');
    expect(sanitizeAddressQuery('Ny\u0000gade "2"; drop')).toBe('Ny gade 2 drop');
    // NFC: "ø" typed as o + combining stroke is not changed, "å" from a + ring is composed
    expect(sanitizeAddressQuery('Gårdvej')).toBe('Gårdvej');
  });

  it('normalises floor and door as the register writes them', () => {
    expect(
      ['st', 'St.', 'stuen', 'kl', 'kælder', '2', '2.', '12', 'k2'].map(normalizeFloor),
    ).toEqual(['st', 'st', 'st', 'kl', 'kl', '2', '2', '12', 'k2']);
    expect(['0', '100', 'top', ''].map(normalizeFloor)).toEqual([null, null, null, null]);
    expect(['tv', 'TH.', 'til venstre', 'midtfor', '3', '12b'].map(normalizeDoor)).toEqual([
      'tv',
      'th',
      'tv',
      'mf',
      '3',
      '12b',
    ]);
    expect(['', 'døren til venstre', '#1'].map(normalizeDoor)).toEqual([null, null, null]);
  });

  it('formats Danish addresses', () => {
    const base = { street: 'Søndergade', houseNo: '1', postcode: '8000', city: 'Aarhus C' };
    expect(formatDanishAddress(base)).toBe('Søndergade 1, 8000 Aarhus C');
    expect(formatDanishAddress({ ...base, floor: '2', door: 'tv' })).toBe(
      'Søndergade 1, 2. tv, 8000 Aarhus C',
    );
    expect(formatDanishAddress({ ...base, floor: 'st', door: null })).toBe(
      'Søndergade 1, st., 8000 Aarhus C',
    );
    expect(formatDanishAddress({ ...base, floor: null, door: '3' })).toBe(
      'Søndergade 1, 3, 8000 Aarhus C',
    );
  });

  it('validates positions (Denmark incl. Bornholm) and saved-address fields', () => {
    expect(reverseQuery.safeParse({ lat: '55.1', lng: '14.7' }).success).toBe(true); // Rønne
    expect(reverseQuery.safeParse({ lat: '59.9', lng: '10.7' }).success).toBe(false); // Oslo
    expect(reverseQuery.safeParse({ lat: '55.6', lng: '7.5' }).success).toBe(false); // North Sea
    const ok = createSavedAddressBody.parse({
      providerId: ID,
      floor: '2.',
      door: 'Til venstre',
      label: '',
    });
    expect(ok).toMatchObject({ floor: '2', door: 'tv', label: null });
    expect(createSavedAddressBody.safeParse({ providerId: ID, floor: 'top' }).success).toBe(false);
    expect(createSavedAddressBody.safeParse({ providerId: 'Søndergade 1' }).success).toBe(false);
    expect(
      createSavedAddressBody.safeParse({ providerId: ID, instructions: 'x'.repeat(301) }).success,
    ).toBe(false);
  });

  it('keeps search text and positions out of the request log', () => {
    expect(redactUrl('/api/v1/addresses/autocomplete?q=Søndergade%201')).toBe(
      '/api/v1/addresses/autocomplete?[redacted]',
    );
    expect(redactUrl('/api/v1/addresses/reverse?lat=56.1&lng=10.2')).toBe(
      '/api/v1/addresses/reverse?[redacted]',
    );
    // Discovery (F11) carries positions too; other public URLs keep their query.
    expect(redactUrl('/api/v1/cuisines?x=1')).toBe('/api/v1/cuisines?x=1');
  });

  it('the fake provider finds addresses without Danish letters and filters by postcode', async () => {
    const fake = new FakeAddressProvider();
    const hits = await fake.autocomplete('sondergade 1', { limit: 8 });
    expect(hits.map((h) => h.text)).toEqual([
      'Søndergade 1, 8000 Aarhus C',
      'Søndergade 1, 7100 Vejle',
    ]);
    expect(
      (await fake.autocomplete('søndergade', { postcode: '7100', limit: 8 })).map(
        (h) => h.postcode,
      ),
    ).toEqual(['7100']);
  });
});

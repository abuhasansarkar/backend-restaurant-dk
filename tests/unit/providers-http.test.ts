import { describe, expect, it } from 'vitest';
import { loadEnv } from '../../src/config/env.js';
import { createCvrProvider, createSmsProvider } from '../../src/config/providers.js';
import { CvrApiProvider } from '../../src/integrations/cvr/cvrapi-provider.js';
import { CvrUnavailableError } from '../../src/integrations/cvr/cvr-provider.js';
import { VirkCvrProvider, virkStreet } from '../../src/integrations/cvr/virk-provider.js';
import {
  GatewayApiSmsProvider,
  SmsSendError,
  TwilioSmsProvider,
} from '../../src/integrations/sms/http-sms-providers.js';

type Call = { url: string; init: RequestInit };

function fakeFetch(status: number, body: unknown) {
  const calls: Call[] = [];
  const fn = (async (url: string | URL, init: RequestInit = {}) => {
    calls.push({ url: String(url), init });
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  }) as typeof fetch;
  return { fn, calls };
}

const header = (c: Call, name: string) => new Headers(c.init.headers).get(name);

/** The minimum env to load the config. */
const base = {
  DATABASE_URL: 'postgres://u:p@localhost:5433/db',
  REDIS_URL: 'redis://localhost:6379',
  JWT_ACCESS_SECRET: 'a-test-secret-that-is-at-least-32-characters',
  DATA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
};

describe('GatewayAPI SMS', () => {
  it('posts the message with the token and an MSISDN without "+"', async () => {
    const f = fakeFetch(200, { ids: [1] });
    const p = new GatewayApiSmsProvider({ token: 'tok', sender: 'RestaurantDK', fetch: f.fn });
    await p.send({ to: '+4512345678', text: 'Din kode er 123456' });
    expect(f.calls[0]!.url).toBe('https://gatewayapi.eu/rest/mtsms');
    expect(header(f.calls[0]!, 'authorization')).toBe('Token tok');
    expect(JSON.parse(String(f.calls[0]!.init.body))).toEqual({
      sender: 'RestaurantDK',
      message: 'Din kode er 123456',
      recipients: [{ msisdn: 4512345678 }],
    });
  });

  it('throws SmsSendError on an error answer', async () => {
    const f = fakeFetch(401, { code: '0x0213' });
    const p = new GatewayApiSmsProvider({ token: 'bad', sender: 'X', fetch: f.fn });
    await expect(p.send({ to: '+4512345678', text: 'hi' })).rejects.toBeInstanceOf(SmsSendError);
  });
});

describe('Twilio SMS', () => {
  it('uses basic auth, From for a number and MessagingServiceSid for MG…', async () => {
    const f = fakeFetch(201, { sid: 'SM1' });
    await new TwilioSmsProvider({
      accountSid: 'AC1',
      authToken: 's',
      from: '+4520202020',
      fetch: f.fn,
    }).send({
      to: '+4512345678',
      text: 'Hej',
    });
    const c = f.calls[0]!;
    expect(c.url).toBe('https://api.twilio.com/2010-04-01/Accounts/AC1/Messages.json');
    expect(header(c, 'authorization')).toBe(`Basic ${Buffer.from('AC1:s').toString('base64')}`);
    const form = new URLSearchParams(String(c.init.body));
    expect(Object.fromEntries(form)).toEqual({
      To: '+4512345678',
      Body: 'Hej',
      From: '+4520202020',
    });

    const g = fakeFetch(201, {});
    const mg = `MG${'a'.repeat(32)}`;
    await new TwilioSmsProvider({ accountSid: 'AC1', authToken: 's', from: mg, fetch: g.fn }).send({
      to: '+4511111111',
      text: 'x',
    });
    expect(new URLSearchParams(String(g.calls[0]!.init.body)).get('MessagingServiceSid')).toBe(mg);
  });
});

describe('cvrapi.dk', () => {
  const ua = 'Restaurant DK - test@example.com';

  it('maps an active company and sends the User-Agent', async () => {
    const f = fakeFetch(200, {
      vat: 12345678,
      name: 'Pizza ApS',
      address: 'Vestergade 1',
      zipcode: '8000',
      city: 'Aarhus C',
      enddate: null,
      companydesc: 'Anpartsselskab',
    });
    const c = await new CvrApiProvider({ userAgent: ua, fetch: f.fn }).lookup('12345678');
    expect(c).toEqual({
      cvr: '12345678',
      name: 'Pizza ApS',
      address: { street: 'Vestergade 1', postcode: '8000', city: 'Aarhus C' },
      status: 'active',
      companyType: 'Anpartsselskab',
    });
    expect(f.calls[0]!.url).toBe('https://cvrapi.dk/api?search=12345678&country=dk');
    expect(header(f.calls[0]!, 'user-agent')).toBe(ua);
  });

  it('ceased on end date or bankruptcy; null when not found or another CVR', async () => {
    const ended = fakeFetch(200, { vat: 12345678, name: 'Old', enddate: '01/01 - 2020' });
    expect(
      (await new CvrApiProvider({ userAgent: ua, fetch: ended.fn }).lookup('12345678'))?.status,
    ).toBe('ceased');
    const bankrupt = fakeFetch(200, { vat: 12345678, name: 'B', creditbankrupt: true });
    expect(
      (await new CvrApiProvider({ userAgent: ua, fetch: bankrupt.fn }).lookup('12345678'))?.status,
    ).toBe('ceased');
    const missing = fakeFetch(404, { error: 'NOT_FOUND' });
    expect(
      await new CvrApiProvider({ userAgent: ua, fetch: missing.fn }).lookup('12345678'),
    ).toBeNull();
    const other = fakeFetch(200, { vat: 87654321, name: 'Other' });
    expect(
      await new CvrApiProvider({ userAgent: ua, fetch: other.fn }).lookup('12345678'),
    ).toBeNull();
  });

  it('quota or network errors mean "register unavailable"', async () => {
    const quota = fakeFetch(429, { error: 'QUOTA_EXCEEDED' });
    await expect(
      new CvrApiProvider({ userAgent: ua, fetch: quota.fn }).lookup('12345678'),
    ).rejects.toBeInstanceOf(CvrUnavailableError);
    const down = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    await expect(
      new CvrApiProvider({ userAgent: ua, fetch: down }).lookup('12345678'),
    ).rejects.toBeInstanceOf(CvrUnavailableError);
  });
});

describe('env and wiring', () => {
  it('requires credentials for the chosen providers', () => {
    expect(() => loadEnv({ ...base, SMS_PROVIDER: 'gatewayapi' })).toThrow(/GATEWAYAPI_TOKEN/);
    expect(() => loadEnv({ ...base, SMS_PROVIDER: 'twilio', TWILIO_ACCOUNT_SID: 'AC' })).toThrow(
      /TWILIO_AUTH_TOKEN/,
    );
    expect(() => loadEnv({ ...base, CVR_PROVIDER: 'cvrapi' })).toThrow(/CVRAPI_USER_AGENT/);
    expect(() => loadEnv({ ...base, CVR_PROVIDER: 'virk' })).toThrow(/CVR_API_USER/);
    expect(() => loadEnv({ ...base, CVR_PROVIDER: 'virk', CVR_API_USER: 'u' })).toThrow(
      /CVR_API_PASSWORD/,
    );
    expect(() =>
      loadEnv({
        ...base,
        SMS_PROVIDER: 'gatewayapi',
        GATEWAYAPI_TOKEN: 't',
        SMS_FALLBACK_PROVIDER: 'gatewayapi',
      }),
    ).toThrow(/SMS_FALLBACK_PROVIDER/);
  });

  it('builds the configured adapters (with failover)', () => {
    const env = loadEnv({
      ...base,
      SMS_PROVIDER: 'gatewayapi',
      GATEWAYAPI_TOKEN: 't',
      SMS_FALLBACK_PROVIDER: 'twilio',
      TWILIO_ACCOUNT_SID: 'AC',
      TWILIO_AUTH_TOKEN: 's',
      TWILIO_FROM: '+4520202020',
      CVR_PROVIDER: 'cvrapi',
      CVRAPI_USER_AGENT: 'Restaurant DK - ops@example.com',
    });
    expect(createSmsProvider(env).name).toBe('gatewayapi+twilio');
    expect(createCvrProvider(env).name).toBe('cvrapi');
  });
});

describe('Virk CVR register (Erhvervsstyrelsen)', () => {
  const hit = (company: object) => ({
    hits: { total: 1, hits: [{ _source: { Vrvirksomhed: company } }] },
  });
  const pizza = {
    cvrNummer: 12345678,
    livsforloeb: [{ periode: { gyldigFra: '2015-01-01', gyldigTil: null } }],
    virksomhedMetadata: {
      sammensatStatus: 'NORMAL',
      nyesteNavn: { navn: 'PIZZA ROMA ApS' },
      nyesteVirksomhedsform: { kortBeskrivelse: 'APS', langBeskrivelse: 'Anpartsselskab' },
      nyesteBeliggenhedsadresse: {
        vejnavn: 'Vestergade',
        husnummerFra: 12,
        bogstavFra: 'A',
        etage: '2',
        sidedoer: 'tv',
        postnummer: 8000,
        postdistrikt: 'Aarhus C',
      },
    },
  };
  const provider = (f: ReturnType<typeof fakeFetch>) =>
    new VirkCvrProvider({ user: 'user', password: 'secret', fetch: f.fn });

  it('one exact term query with Basic auth; maps the company', async () => {
    const f = fakeFetch(200, hit(pizza));
    expect(await provider(f).lookup('12345678')).toEqual({
      cvr: '12345678',
      name: 'PIZZA ROMA ApS',
      address: { street: 'Vestergade 12A, 2. tv', postcode: '8000', city: 'Aarhus C' },
      status: 'active',
      companyType: 'Anpartsselskab',
    });
    const call = f.calls[0]!;
    expect(call.url).toBe('http://distribution.virk.dk/cvr-permanent/virksomhed/_search');
    expect(call.init.method).toBe('POST');
    expect(header(call, 'authorization')).toBe(
      `Basic ${Buffer.from('user:secret').toString('base64')}`,
    );
    expect(JSON.parse(String(call.init.body))).toMatchObject({
      query: { term: { 'Vrvirksomhed.cvrNummer': 12345678 } },
      size: 1,
    });
  });

  it('ceased when the status is not NORMAL/Aktiv or the lifetime has ended', async () => {
    for (const company of [
      { ...pizza, virksomhedMetadata: { ...pizza.virksomhedMetadata, sammensatStatus: 'Ophørt' } },
      {
        ...pizza,
        virksomhedMetadata: { ...pizza.virksomhedMetadata, sammensatStatus: 'UNDER KONKURS' },
      },
      {
        ...pizza,
        livsforloeb: [{ periode: { gyldigFra: '2015-01-01', gyldigTil: '2022-02-01' } }],
      },
    ]) {
      expect((await provider(fakeFetch(200, hit(company))).lookup('12345678'))?.status).toBe(
        'ceased',
      );
    }
    const aktiv = {
      ...pizza,
      virksomhedMetadata: { ...pizza.virksomhedMetadata, sammensatStatus: 'Aktiv' },
    };
    expect((await provider(fakeFetch(200, hit(aktiv))).lookup('12345678'))?.status).toBe('active');
  });

  it('null without a hit or for another CVR', async () => {
    expect(
      await provider(fakeFetch(200, { hits: { total: 0, hits: [] } })).lookup('12345678'),
    ).toBeNull();
    expect(
      await provider(fakeFetch(200, hit({ ...pizza, cvrNummer: 87654321 }))).lookup('12345678'),
    ).toBeNull();
  });

  it('wrong credentials, errors and timeouts mean "register unavailable"', async () => {
    for (const f of [
      fakeFetch(401, 'Unauthorized'),
      fakeFetch(503, {}),
      fakeFetch(200, '<html>'),
    ]) {
      await expect(provider(f).lookup('12345678')).rejects.toBeInstanceOf(CvrUnavailableError);
    }
    const down = (async () => {
      throw new DOMException('timed out', 'TimeoutError');
    }) as unknown as typeof fetch;
    await expect(
      new VirkCvrProvider({ user: 'u', password: 'p', fetch: down }).lookup('12345678'),
    ).rejects.toBeInstanceOf(CvrUnavailableError);
  });

  it('formats house number ranges, c/o, PO boxes and free text', () => {
    expect(
      virkStreet({
        vejnavn: 'Havnegade',
        husnummerFra: 2,
        husnummerTil: 4,
        bogstavTil: 'B',
        conavn: 'Jensen',
      }),
    ).toBe('c/o Jensen, Havnegade 2-4B');
    expect(virkStreet({ postboks: 100 })).toBe('Postboks 100');
    expect(virkStreet({ fritekst: ' Unit 5, Foreign Rd ' })).toBe('Unit 5, Foreign Rd');
    expect(virkStreet(null)).toBe('');
  });

  it('the factory builds it from the env', () => {
    const env = loadEnv({
      ...base,
      CVR_PROVIDER: 'virk',
      CVR_API_USER: 'u',
      CVR_API_PASSWORD: 'p',
    });
    expect(env.CVR_API_BASE_URL).toBe('http://distribution.virk.dk');
    expect(createCvrProvider(env).name).toBe('virk');
  });
});

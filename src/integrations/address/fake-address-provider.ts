import type { GeoPoint } from '../../models/columns.js';
import { distanceMeters } from '../../utils/geo.js';
import {
  AddressProviderUnavailableError,
  addressLine,
  type AddressProvider,
  type AddressSuggestion,
  type DkAddress,
  type Postcode,
} from './address-provider.js';

/**
 * Development/test data: a few sample addresses with approximate coordinates and a subset of the
 * postcode list. Not register data; refused in production.
 */
export const FAKE_POSTCODES: Postcode[] = [
  ['1050', 'København K', '101'],
  ['1165', 'København K', '101'],
  ['1620', 'København V', '101'],
  ['2000', 'Frederiksberg', '147'],
  ['2100', 'København Ø', '101'],
  ['2200', 'København N', '101'],
  ['2300', 'København S', '101'],
  ['2400', 'København NV', '101'],
  ['2450', 'København SV', '101'],
  ['2500', 'Valby', '101'],
  ['2800', 'Kongens Lyngby', '173'],
  ['2900', 'Hellerup', '157'],
  ['3000', 'Helsingør', '217'],
  ['3700', 'Rønne', '400'],
  ['4000', 'Roskilde', '265'],
  ['5000', 'Odense C', '461'],
  ['5200', 'Odense V', '461'],
  ['6000', 'Kolding', '621'],
  ['6700', 'Esbjerg', '561'],
  ['7100', 'Vejle', '630'],
  ['8000', 'Aarhus C', '751'],
  ['8200', 'Aarhus N', '751'],
  ['8210', 'Aarhus V', '751'],
  ['8260', 'Viby J', '751'],
  ['8900', 'Randers C', '730'],
  ['9000', 'Aalborg', '851'],
  ['9220', 'Aalborg Øst', '851'],
].map(([code, name, municipalityCode]) => ({
  code: code!,
  name: name!,
  municipalityCode: municipalityCode!,
}));

/** Roughly the middle of each postcode. */
const FAKE_CENTRES: Record<string, [number, number]> = {
  1050: [55.681, 12.585],
  1165: [55.679, 12.572],
  1620: [55.6735, 12.556],
  2000: [55.6785, 12.525],
  2100: [55.706, 12.577],
  2200: [55.694, 12.549],
  2300: [55.649, 12.6],
  2400: [55.708, 12.53],
  2450: [55.65, 12.54],
  2500: [55.661, 12.505],
  2800: [55.775, 12.5],
  2900: [55.73, 12.57],
  3000: [56.03, 12.59],
  3700: [55.1, 14.71],
  4000: [55.642, 12.08],
  5000: [55.398, 10.388],
  5200: [55.394, 10.34],
  6000: [55.49, 9.47],
  6700: [55.47, 8.45],
  7100: [55.71, 9.54],
  8000: [56.153, 10.203],
  8200: [56.19, 10.19],
  8210: [56.165, 10.15],
  8260: [56.125, 10.16],
  8900: [56.46, 10.036],
  9000: [57.04, 9.92],
  9220: [57.03, 9.99],
};

const city = (postcode: string) => FAKE_POSTCODES.find((p) => p.code === postcode)!;
const fakeId = (n: number) => `0000a0de-0000-4000-8000-${String(n).padStart(12, '0')}`;

const SAMPLE: [string, string, string, number, number][] = [
  ['Vesterbrogade', '1', '1620', 55.6747, 12.5655],
  ['Vesterbrogade', '10', '1620', 55.6742, 12.5627],
  ['Nørrebrogade', '20', '2200', 55.6889, 12.556],
  ['Østerbrogade', '50', '2100', 55.699, 12.577],
  ['Amagerbrogade', '100', '2300', 55.662, 12.604],
  ['Falkoner Allé', '1', '2000', 55.681, 12.534],
  ['Valby Langgade', '50', '2500', 55.664, 12.51],
  ['Søndergade', '1', '8000', 56.155, 10.208],
  ['Søndergade', '20', '8000', 56.1555, 10.2075],
  ['Store Torv', '1', '8000', 56.1567, 10.2108],
  ['Nørregade', '10', '8000', 56.159, 10.209],
  ['Randersvej', '100', '8200', 56.175, 10.195],
  ['Silkeborgvej', '50', '8000', 56.15, 10.185],
  ['Vestergade', '10', '5000', 55.396, 10.383],
  ['Kongensgade', '30', '5000', 55.3965, 10.386],
  ['Boulevarden', '10', '9000', 57.047, 9.92],
  ['Algade', '20', '9000', 57.048, 9.919],
  ['Store Torv', '5', '3700', 55.1, 14.704],
  ['Jernbanegade', '5', '6700', 55.468, 8.452],
  ['Algade', '10', '4000', 55.6415, 12.083],
  ['Søndergade', '1', '7100', 55.709, 9.535],
];

export const FAKE_ADDRESSES: DkAddress[] = SAMPLE.map(
  ([street, houseNo, postcode, lat, lng], i) => ({
    id: fakeId(i + 1),
    street,
    houseNo,
    postcode,
    city: city(postcode).name,
    municipalityCode: city(postcode).municipalityCode,
    location: { lat, lng },
  }),
);

/** Lower case, Danish letters folded, so "sondergade" finds "Søndergade". */
const fold = (s: string) =>
  s.toLowerCase().replace(/æ/g, 'ae').replace(/ø/g, 'o').replace(/å/g, 'a').replace(/é/g, 'e');

/** Development/test provider. Set `failing` to simulate an outage. */
export class FakeAddressProvider implements AddressProvider {
  readonly name: string = 'fake';
  failing = false;
  calls = 0;

  private check() {
    this.calls += 1;
    if (this.failing) throw new AddressProviderUnavailableError('Fake outage');
  }

  async autocomplete(q: string, opts: { postcode?: string; limit: number }) {
    this.check();
    const tokens = fold(q)
      .split(/[\s,]+/)
      .filter(Boolean);
    return FAKE_ADDRESSES.filter((a) => !opts.postcode || a.postcode === opts.postcode)
      .filter((a) => {
        const text = fold(addressLine(a));
        return tokens.every((t) => text.includes(t));
      })
      .slice(0, opts.limit)
      .map((a): AddressSuggestion => ({
        id: a.id,
        text: addressLine(a),
        postcode: a.postcode,
        city: a.city,
        location: a.location,
      }));
  }

  async resolve(id: string) {
    this.check();
    return FAKE_ADDRESSES.find((a) => a.id === id) ?? null;
  }

  async reverse(point: GeoPoint) {
    this.check();
    let best: DkAddress | null = null;
    for (const a of FAKE_ADDRESSES) {
      if (!best || distanceMeters(point, a.location) < distanceMeters(point, best.location))
        best = a;
    }
    return best;
  }

  async postcodeArea(code: string) {
    this.check();
    const centre = FAKE_CENTRES[code];
    if (!centre) return null;
    return { postcode: code, city: city(code).name, location: { lat: centre[0], lng: centre[1] } };
  }

  async listPostcodes() {
    this.check();
    return FAKE_POSTCODES;
  }
}

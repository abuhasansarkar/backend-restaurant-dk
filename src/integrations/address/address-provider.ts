import type { GeoPoint } from '../../models/columns.js';

/**
 * A Danish access address (adgangsadresse) from the official address register (DAR), with
 * coordinates in WGS84. Floor and door are not part of it: customers add them (F09 §3).
 */
export interface DkAddress {
  /** Stable provider id: the DAR access-address UUID. */
  id: string;
  street: string;
  houseNo: string;
  postcode: string;
  city: string;
  municipalityCode: string | null;
  location: GeoPoint;
}

export interface AddressSuggestion {
  id: string;
  /** e.g. "Søndergade 1, 8000 Aarhus C" */
  text: string;
  postcode: string;
  city: string;
  /** Some providers include coordinates in suggestions; resolve() always has them. */
  location: GeoPoint | null;
}

export interface Postcode {
  code: string;
  name: string;
  municipalityCode: string | null;
}

/** A whole postcode, to look around in before the exact address is known. */
export interface PostcodeArea {
  postcode: string;
  city: string;
  /** The middle of the area. */
  location: GeoPoint;
}

/** The address service could not be reached (network, timeout, 5xx): try again or fall back. */
export class AddressProviderUnavailableError extends Error {
  constructor(message = 'Address provider unavailable') {
    super(message);
    this.name = 'AddressProviderUnavailableError';
  }
}

/** Adapter interface (F09 §7). Implementations are chosen by ADDRESS_PROVIDER. */
export interface AddressProvider {
  readonly name: string;
  autocomplete(q: string, opts: { postcode?: string; limit: number }): Promise<AddressSuggestion[]>;
  /** null = no address with this id. */
  resolve(id: string): Promise<DkAddress | null>;
  /** The nearest address to a point, however far; the caller applies the distance rule. */
  reverse(point: GeoPoint): Promise<DkAddress | null>;
  /** null = no such postcode, or one without an area (used by a single company). */
  postcodeArea(code: string): Promise<PostcodeArea | null>;
  /** The official postcode list (for the `postcodes` table). */
  listPostcodes(): Promise<Postcode[]>;
}

/** No provider configured: every call is "unavailable" (503). Refused in production. */
export class UnconfiguredAddressProvider implements AddressProvider {
  readonly name = 'none';
  private fail(): never {
    throw new AddressProviderUnavailableError('No address provider configured (ADDRESS_PROVIDER)');
  }
  autocomplete(): Promise<AddressSuggestion[]> {
    return Promise.resolve().then(() => this.fail());
  }
  resolve(): Promise<DkAddress | null> {
    return Promise.resolve().then(() => this.fail());
  }
  reverse(): Promise<DkAddress | null> {
    return Promise.resolve().then(() => this.fail());
  }
  postcodeArea(): Promise<PostcodeArea | null> {
    return Promise.resolve().then(() => this.fail());
  }
  listPostcodes(): Promise<Postcode[]> {
    return Promise.resolve().then(() => this.fail());
  }
}

/** "Søndergade 1, 8000 Aarhus C" */
export const addressLine = (a: {
  street: string;
  houseNo: string;
  postcode: string;
  city: string;
}) => `${a.street} ${a.houseNo}, ${a.postcode} ${a.city}`;

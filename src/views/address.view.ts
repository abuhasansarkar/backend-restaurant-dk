import type {
  AddressSuggestion,
  DkAddress,
  PostcodeArea,
} from '../integrations/address/address-provider.js';
import type { CustomerAddress, PostcodeRow } from '../models/addresses.js';
import { formatDanishAddress } from '../utils/address.js';

export const suggestionView = (s: AddressSuggestion) => ({
  providerId: s.id,
  text: s.text,
  postcode: s.postcode,
  city: s.city,
  location: s.location,
});

export const areaView = (a: PostcodeArea) => ({
  text: `${a.postcode} ${a.city}`,
  postcode: a.postcode,
  city: a.city,
  location: a.location,
});

export const addressView = (a: DkAddress) => ({
  providerId: a.id,
  text: formatDanishAddress(a),
  street: a.street,
  houseNo: a.houseNo,
  postcode: a.postcode,
  city: a.city,
  municipalityCode: a.municipalityCode,
  location: a.location,
});

export const postcodeView = (p: PostcodeRow) => ({
  code: p.code,
  name: p.name,
  municipalityCode: p.municipalityCode,
  active: p.active,
});

export const savedAddressView = (a: CustomerAddress) => ({
  id: a.id,
  label: a.label,
  text: formatDanishAddress(a),
  providerId: a.darId,
  street: a.street,
  houseNo: a.houseNo,
  floor: a.floor,
  door: a.door,
  postcode: a.postcode,
  city: a.city,
  location: a.location,
  instructions: a.instructions,
  isDefault: a.isDefault,
  createdAt: a.createdAt.toISOString(),
});

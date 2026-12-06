import { z } from 'zod';
import {
  ADDRESS_INSTRUCTIONS_MAX,
  ADDRESS_LABEL_MAX,
  AUTOCOMPLETE_MAX_CHARS,
  AUTOCOMPLETE_MIN_CHARS,
} from '../config/address.js';
import { normalizeDoor, normalizeFloor } from '../utils/address.js';
import { DENMARK_BOUNDS } from '../utils/geo.js';

const postcode = z.string().regex(/^\d{4}$/, 'must be 4 digits');

/** DAR ids are UUIDs; any UUID-shaped id is accepted (providers do not all use RFC variants). */
const providerId = z.guid();

export const autocompleteQuery = z.object({
  q: z.string().trim().min(AUTOCOMPLETE_MIN_CHARS).max(AUTOCOMPLETE_MAX_CHARS),
  postcode: postcode.optional(),
});

export const resolveParams = z.object({ providerId });

/** Denmark incl. Bornholm (F09 §6); positions elsewhere are rejected before any lookup. */
export const reverseQuery = z.object({
  lat: z.coerce.number().min(DENMARK_BOUNDS.minLat).max(DENMARK_BOUNDS.maxLat),
  lng: z.coerce.number().min(DENMARK_BOUNDS.minLng).max(DENMARK_BOUNDS.maxLng),
  /** GPS accuracy in metres, as reported by the device. */
  accuracy: z.coerce.number().min(0).max(100_000).optional(),
});

export const postcodeParams = z.object({ code: postcode });

export const savedAddressParams = z.object({ addressId: z.uuid() });

/** Empty strings clear a field. */
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullable()
    .transform((v) => (v ? v : null))
    .optional();

export const floorField = z
  .string()
  .max(10)
  .nullable()
  .transform((v, ctx) => {
    if (!v?.trim()) return null;
    const f = normalizeFloor(v);
    if (!f) ctx.addIssue({ code: 'custom', message: 'floor must be st, kl, 1–99 or k1–k9' });
    return f;
  })
  .optional();

export const doorField = z
  .string()
  .max(20)
  .nullable()
  .transform((v, ctx) => {
    if (!v?.trim()) return null;
    const d = normalizeDoor(v);
    if (!d)
      ctx.addIssue({
        code: 'custom',
        message: 'door must be tv, th, mf or up to 4 letters/digits',
      });
    return d;
  })
  .optional();

const editable = {
  label: optionalText(ADDRESS_LABEL_MAX),
  floor: floorField,
  door: doorField,
  instructions: optionalText(ADDRESS_INSTRUCTIONS_MAX),
};

export const createSavedAddressBody = z.object({
  /** From autocomplete, resolve or reverse: free-text addresses are not accepted (F09 §3). */
  providerId,
  ...editable,
  isDefault: z.boolean().optional(),
});

export const updateSavedAddressBody = z
  .object({ ...editable, isDefault: z.literal(true).optional() })
  .refine((b) => Object.values(b).some((v) => v !== undefined), 'nothing to update');

export type AutocompleteQuery = z.infer<typeof autocompleteQuery>;
export type ReverseQuery = z.infer<typeof reverseQuery>;
export type CreateSavedAddressBody = z.infer<typeof createSavedAddressBody>;
export type UpdateSavedAddressBody = z.infer<typeof updateSavedAddressBody>;

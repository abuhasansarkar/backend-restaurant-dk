import { z } from 'zod';
import {
  autocompleteQuery,
  createSavedAddressBody,
  postcodeParams,
  resolveParams,
  reverseQuery,
  savedAddressParams,
  updateSavedAddressBody,
} from '../../validators/address.validators.js';
import { problemResponse, registry } from '../registry.js';
import { json } from './merchant.docs.js';

// ---------- Schemas (F09) ----------

const Point = z.object({ lat: z.number(), lng: z.number() }).openapi({ description: 'WGS84' });

const SuggestionSchema = registry.register(
  'AddressSuggestion',
  z.object({
    providerId: z
      .string()
      .openapi({ description: 'DAR access-address id: send it to resolve or save' }),
    text: z.string().openapi({ example: 'Søndergade 1, 8000 Aarhus C' }),
    postcode: z.string(),
    city: z.string(),
    location: Point.nullable().openapi({ description: 'Not every provider returns it here' }),
  }),
);

const AreaSchema = registry.register(
  'PostcodeArea',
  z.object({
    text: z.string().openapi({ example: '2200 København N' }),
    postcode: z.string(),
    city: z.string(),
    location: Point.openapi({ description: 'The middle of the area' }),
  }),
);

const AddressSchema = registry.register(
  'DkAddress',
  z.object({
    providerId: z.string(),
    text: z.string(),
    street: z.string(),
    houseNo: z.string(),
    postcode: z.string(),
    city: z.string(),
    municipalityCode: z.string().nullable(),
    location: Point,
  }),
);

const SavedAddressSchema = registry.register(
  'SavedAddress',
  z.object({
    id: z.uuid(),
    label: z.string().nullable(),
    text: z.string().openapi({ example: 'Søndergade 1, 2. tv, 8000 Aarhus C' }),
    providerId: z.string(),
    street: z.string(),
    houseNo: z.string(),
    floor: z.string().nullable(),
    door: z.string().nullable(),
    postcode: z.string(),
    city: z.string(),
    location: Point,
    instructions: z.string().nullable(),
    isDefault: z.boolean(),
    createdAt: z.string(),
  }),
);

const unavailable = { 503: problemResponse('ADDRESS_SERVICE_UNAVAILABLE') };
const rateLimited = { 429: problemResponse('RATE_LIMITED') };

registry.registerPath({
  method: 'get',
  path: '/api/v1/addresses/autocomplete',
  tags: ['Addresses'],
  summary: 'Address suggestions while typing (max 8)',
  description:
    'At least 3 characters; 30 requests/min per IP; cached 24 h server-side. Cache-Control: private, max-age=300. ' +
    '`area` is the whole postcode when only a postcode was typed ("2200", "2200 København N"): use its location to list restaurants. An order still needs an address.',
  request: { query: autocompleteQuery },
  responses: {
    200: {
      description: 'Suggestions',
      ...json(z.object({ items: z.array(SuggestionSchema), area: AreaSchema.nullable() })),
    },
    400: problemResponse('VALIDATION_FAILED / QUERY_TOO_SHORT'),
    ...rateLimited,
    ...unavailable,
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/v1/addresses/resolve/{providerId}',
  tags: ['Addresses'],
  summary: 'The full address with coordinates',
  request: { params: resolveParams },
  responses: {
    200: { description: 'Address', ...json(AddressSchema) },
    404: problemResponse('ADDRESS_NOT_FOUND'),
    ...rateLimited,
    ...unavailable,
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/v1/addresses/reverse',
  tags: ['Addresses'],
  summary: '"Use my location": the nearest address within 100 m',
  description:
    'Positions outside Denmark are rejected (400). `confirm: true` when the GPS accuracy is worse than 100 m: let the customer check the address or type it.',
  request: { query: reverseQuery },
  responses: {
    200: {
      description: 'Address',
      ...json(
        z.object({
          address: AddressSchema,
          distanceMeters: z.number().int(),
          confirm: z.boolean(),
        }),
      ),
    },
    400: problemResponse('VALIDATION_FAILED'),
    404: problemResponse('ADDRESS_NOT_FOUND'),
    ...rateLimited,
    ...unavailable,
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/v1/postcodes/{code}',
  tags: ['Addresses'],
  summary: 'Check a postcode',
  request: { params: postcodeParams },
  responses: {
    200: {
      description: 'Postcode',
      ...json(
        z.object({
          code: z.string(),
          name: z.string(),
          municipalityCode: z.string().nullable(),
          active: z.boolean(),
        }),
      ),
    },
    404: problemResponse('POSTCODE_NOT_FOUND'),
  },
});

const signedIn = { 401: problemResponse('UNAUTHORIZED') };

registry.registerPath({
  method: 'get',
  path: '/api/v1/me/addresses',
  tags: ['Addresses'],
  summary: 'My saved addresses (default first)',
  responses: {
    200: { description: 'Addresses', ...json(z.object({ items: z.array(SavedAddressSchema) })) },
    ...signedIn,
  },
});

registry.registerPath({
  method: 'post',
  path: '/api/v1/me/addresses',
  tags: ['Addresses'],
  summary: 'Save an address (from a suggestion or "use my location")',
  description:
    'Only provider addresses: send the `providerId`, add floor, door and instructions. At most 10; the first one becomes the default.',
  request: { body: json(createSavedAddressBody) },
  responses: {
    201: { description: 'Saved', ...json(SavedAddressSchema) },
    400: problemResponse('VALIDATION_FAILED'),
    409: problemResponse('LIMIT_REACHED'),
    422: problemResponse('ADDRESS_NOT_FOUND'),
    ...signedIn,
    ...unavailable,
  },
});

registry.registerPath({
  method: 'patch',
  path: '/api/v1/me/addresses/{addressId}',
  tags: ['Addresses'],
  summary: 'Change label, floor, door or instructions, or make it the default',
  description: 'The address itself cannot change: save a new one instead.',
  request: { params: savedAddressParams, body: json(updateSavedAddressBody) },
  responses: {
    200: { description: 'Updated', ...json(SavedAddressSchema) },
    400: problemResponse('VALIDATION_FAILED'),
    404: problemResponse('NOT_FOUND'),
    ...signedIn,
  },
});

registry.registerPath({
  method: 'delete',
  path: '/api/v1/me/addresses/{addressId}',
  tags: ['Addresses'],
  summary: 'Delete a saved address (the oldest remaining becomes the default)',
  request: { params: savedAddressParams },
  responses: { 204: { description: 'Deleted' }, 404: problemResponse('NOT_FOUND'), ...signedIn },
});

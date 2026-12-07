import { z } from 'zod';
import { EXPORT_COOLDOWN_MINUTES, EXPORT_TTL_HOURS } from '../../config/privacy.js';
import { CONSENT_TYPES, DATA_EXPORT_STATUSES } from '../../models/privacy.js';
import * as pv from '../../validators/privacy.validators.js';
import { problemResponse, registry } from '../registry.js';

// ---------- Privacy & GDPR (F22) ----------

const json = (schema: z.ZodType) => ({ content: { 'application/json': { schema } } });
const signedIn = { 401: problemResponse('UNAUTHORIZED') };
const reauthErrors = {
  400: problemResponse('REAUTH_REQUIRED, VALIDATION_FAILED, OTP_INVALID, OTP_EXPIRED'),
  403: problemResponse('REAUTH_FAILED'),
  429: problemResponse('RATE_LIMITED (10 confirmations per 15 minutes)'),
};
const reauthNote =
  'Confirm with `password`, or with `otp`: an SMS code from `POST /auth/otp/request {phone: <your verified phone>, purpose: "reauth"}`.';

const ConsentsSchema = registry.register(
  'Consents',
  z.object({
    items: z.array(
      z.object({
        type: z.enum(CONSENT_TYPES),
        granted: z.boolean(),
        version: z.string().nullable(),
        updatedAt: z.iso.datetime().nullable(),
      }),
    ),
  }),
);

const DataExportSchema = registry.register(
  'DataExport',
  z.object({
    id: z.uuid(),
    status: z.enum(DATA_EXPORT_STATUSES),
    bytes: z.number().int().nullable(),
    createdAt: z.iso.datetime(),
    readyAt: z.iso.datetime().nullable(),
    expiresAt: z.iso.datetime().nullable(),
    downloadUrl: z.string().nullable(),
  }),
);

registry.registerPath({
  method: 'get',
  path: '/api/v1/me/consents',
  tags: ['Me'],
  summary: 'My consents (analytics cookies, marketing)',
  description: 'The current choice per type; `false` until one is recorded.',
  responses: { 200: { description: 'Consents', ...json(ConsentsSchema) }, ...signedIn },
});

registry.registerPath({
  method: 'put',
  path: '/api/v1/me/consents',
  tags: ['Me'],
  summary: 'Record consent choices (from the cookie banner or settings)',
  description:
    'Each change is stored as a new row with the text `version`, so the history shows what was agreed to and when. Marketing also sets the customer flag.',
  request: { body: json(pv.saveConsentsBody) },
  responses: {
    200: { description: 'The current choices', ...json(ConsentsSchema) },
    400: problemResponse('VALIDATION_FAILED'),
    ...signedIn,
  },
});

registry.registerPath({
  method: 'post',
  path: '/api/v1/me/exports',
  tags: ['Me'],
  summary: 'Download my data: start an export',
  description: `${reauthNote} The file is made in the background (an email and an in-app message say when it is ready) and can be downloaded for ${EXPORT_TTL_HOURS} hours. It holds the profile, addresses, every checkout and order (also guest orders with your verified phone), complaints, consents, messages, sessions and staff memberships. One export per ${EXPORT_COOLDOWN_MINUTES} minutes.`,
  request: { body: json(pv.reauthBody) },
  responses: {
    202: { description: 'Started', ...json(DataExportSchema) },
    ...reauthErrors,
    409: problemResponse('EXPORT_IN_PROGRESS'),
    ...signedIn,
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/v1/me/exports',
  tags: ['Me'],
  summary: 'My recent exports (newest first, 10)',
  responses: {
    200: { description: 'Exports', ...json(z.object({ items: z.array(DataExportSchema) })) },
    ...signedIn,
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/v1/me/exports/{id}',
  tags: ['Me'],
  summary: 'An export: pending, ready, failed or expired',
  request: { params: pv.exportParams },
  responses: {
    200: { description: 'Export', ...json(DataExportSchema) },
    404: problemResponse('NOT_FOUND'),
    ...signedIn,
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/v1/me/exports/{id}/download',
  tags: ['Me'],
  summary: 'Download the export (JSON file)',
  description: 'Stored encrypted; only you can download it, until it expires.',
  request: { params: pv.exportParams },
  responses: {
    200: {
      description: 'restaurant-dk-data-YYYY-MM-DD.json',
      content: { 'application/json': { schema: z.record(z.string(), z.unknown()) } },
    },
    404: problemResponse('NOT_FOUND'),
    409: problemResponse('EXPORT_NOT_READY'),
    410: problemResponse('EXPORT_EXPIRED'),
    ...signedIn,
  },
});

registry.registerPath({
  method: 'delete',
  path: '/api/v1/me',
  tags: ['Me'],
  summary: 'Delete my account',
  description: `${reauthNote} The account closes at once (every session ends) and the personal data is removed: name → "Slettet bruger", email, phone and password cleared, addresses, carts, messages and push subscriptions deleted. Orders stay for the restaurants' bookkeeping (amounts, items, dates) without name, phone, address or notes. Refused while an order or a delivery is in progress, for business owners and for admins.`,
  request: { body: json(pv.reauthBody) },
  responses: {
    204: { description: 'Deleted' },
    ...reauthErrors,
    409: problemResponse('ACCOUNT_HAS_OPEN_ORDERS, ACCOUNT_IS_OWNER, ACCOUNT_IS_ADMIN'),
    ...signedIn,
  },
});

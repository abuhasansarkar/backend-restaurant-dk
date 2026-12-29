import { z } from 'zod';
import { adminAuditQuery } from '../../validators/audit.validators.js';
import {
  applicationListQuery,
  approveBody,
  importQuery,
  reasonBody,
} from '../../validators/onboarding.validators.js';
import { problemResponse, registry } from '../registry.js';

const AuditEntrySchema = registry.register(
  'AuditEntry',
  z.object({
    id: z.uuid(),
    createdAt: z.string(),
    actor: z.object({ userId: z.uuid().nullable(), role: z.string(), name: z.string().nullable() }),
    action: z.string(),
    entity: z.string(),
    entityId: z.string().nullable(),
    merchantId: z.uuid().nullable(),
    restaurantId: z.uuid().nullable(),
    before: z.record(z.string(), z.unknown()).nullable(),
    after: z.record(z.string(), z.unknown()).nullable(),
    reason: z.string().nullable(),
    metadata: z.record(z.string(), z.unknown()).nullable(),
    ip: z.string().nullable(),
    userAgent: z.string().nullable(),
    requestId: z.string().nullable(),
  }),
);

registry.registerPath({
  method: 'get',
  path: '/api/v1/admin/audit-logs',
  tags: ['Admin'],
  summary: 'Search the audit log (newest first)',
  description: 'Date range max 92 days, default the last 7 days. Paginate with `nextCursor`.',
  'x-permissions': ['admin.audit.read'],
  request: { query: adminAuditQuery },
  responses: {
    200: {
      description: 'Audit entries',
      content: {
        'application/json': {
          schema: z.object({ items: z.array(AuditEntrySchema), nextCursor: z.string().nullable() }),
        },
      },
    },
    400: problemResponse('VALIDATION_FAILED, INVALID_RANGE, RANGE_TOO_LARGE, INVALID_CURSOR'),
    401: problemResponse('UNAUTHORIZED'),
    403: problemResponse('FORBIDDEN'),
  },
});

// ---------- Merchant applications and terminals (F05) ----------

const adminJson = (schema: z.ZodType) => ({ content: { 'application/json': { schema } } });
const adminErrors = { 401: problemResponse('UNAUTHORIZED'), 403: problemResponse('FORBIDDEN') };
const idParam = { params: z.object({ id: z.uuid() }) };
const AdminApplication = z.record(z.string(), z.unknown()).openapi('AdminMerchantApplication', {
  description: 'Application with merchant, applicant, terminals (match at claim and now) and terms',
});

const admin = (
  method: 'get' | 'post',
  path: string,
  permission: string,
  rest: Record<string, unknown>,
) =>
  registry.registerPath({
    method,
    path: `/api/v1/admin${path}`,
    tags: ['Admin'],
    'x-permissions': [permission],
    responses: {},
    ...rest,
  } as Parameters<typeof registry.registerPath>[0]);

admin('get', '/merchant-applications', 'admin.merchant.review', {
  summary: 'Merchant applications (oldest first)',
  request: { query: applicationListQuery },
  responses: {
    200: {
      description: 'Applications',
      ...adminJson(
        z.object({
          items: z.array(z.record(z.string(), z.unknown())),
          nextCursor: z.string().nullable(),
        }),
      ),
    },
    ...adminErrors,
  },
});
admin('get', '/merchant-applications/{id}', 'admin.merchant.review', {
  summary: 'One application, with live sold-terminal match results',
  request: idParam,
  responses: {
    200: { description: 'Application', ...adminJson(AdminApplication) },
    ...adminErrors,
  },
});
admin('post', '/merchant-applications/{id}/approve', 'admin.merchant.review', {
  summary: 'Approve: merchant verified, pending terminals verified (except rejectPosDeviceIds)',
  description:
    'A note is required when a terminal does not match our sales records. If the company details were typed by the applicant (checklist.cvrVerified = false), cvrVerifiedManually must be true.',
  request: { ...idParam, body: adminJson(approveBody) },
  responses: {
    200: { description: 'Approved', ...adminJson(AdminApplication) },
    400: problemResponse('NOTE_REQUIRED, CVR_NOT_VERIFIED, NO_POS_DEVICE'),
    409: problemResponse('APPLICATION_NOT_PENDING'),
    ...adminErrors,
  },
});
admin('post', '/merchant-applications/{id}/reject', 'admin.merchant.review', {
  summary: 'Reject with a reason (the applicant is emailed and may apply again)',
  request: { ...idParam, body: adminJson(reasonBody) },
  responses: {
    200: { description: 'Rejected', ...adminJson(AdminApplication) },
    409: problemResponse('APPLICATION_NOT_PENDING'),
    ...adminErrors,
  },
});
admin('post', '/sold-terminals/import', 'admin.merchant.review', {
  summary: 'Import the sold-terminal list (CSV); dryRun=true (default) returns the diff only',
  description:
    'Columns: serial_no, invoice_no, sold_to_cvr?, sold_at? (YYYY-MM-DD), provider?. Idempotent per serial. A file with errors is refused as a whole.',
  request: {
    query: importQuery,
    body: { content: { 'text/csv': { schema: z.string() } } },
  },
  responses: {
    200: { description: 'Import report', ...adminJson(z.record(z.string(), z.unknown())) },
    400: problemResponse('CSV_EMPTY, CSV_MISSING_COLUMN, CSV_TOO_LARGE, IMPORT_HAS_ERRORS'),
    415: problemResponse('UNSUPPORTED_MEDIA_TYPE'),
    ...adminErrors,
  },
});
for (const action of ['deactivate', 'reactivate'] as const) {
  admin('post', `/pos-devices/{id}/${action}`, 'admin.merchant.review', {
    summary:
      action === 'deactivate'
        ? 'Terminal returned or unused (starts the 30-day grace period if it was the last one)'
        : 'Terminal back in use',
    request: { ...idParam, body: adminJson(reasonBody) },
    responses: {
      200: { description: 'Terminal' },
      409: problemResponse('INVALID_STATE'),
      ...adminErrors,
    },
  });
}
for (const action of ['suspend', 'reinstate'] as const) {
  admin('post', `/merchants/{id}/${action}`, 'admin.merchant.suspend', {
    summary:
      action === 'suspend'
        ? 'Suspend a merchant (restaurants hidden, staff read-only)'
        : 'Reinstate a merchant (restaurants come back paused)',
    request: { ...idParam, body: adminJson(reasonBody) },
    responses: {
      204: { description: 'Done' },
      409: problemResponse('INVALID_STATE'),
      ...adminErrors,
    },
  });
}

import { z } from 'zod';
import { adminAuditQuery } from '../../validators/audit.validators.js';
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

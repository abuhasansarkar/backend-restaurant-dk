import { z } from 'zod';
import {
  COMPLAINT_MESSAGE_MAX,
  CUSTOMER_COMPLAINT_RATE_LIMIT,
  CUSTOMER_COMPLAINT_WINDOW_DAYS,
} from '../../config/admin.js';
import { COMPLAINT_CATEGORIES, COMPLAINT_STATUSES } from '../../models/admin.js';
import * as cv from '../../validators/complaint.validators.js';
import { COMPLAINT_PHOTOS_MAX } from '../../config/media.js';
import { MEDIA_STATUSES } from '../../models/media.js';
import { problemResponse, registry } from '../registry.js';

// ---------- Customer problem reports (C11) ----------

const CustomerComplaintSchema = registry.register(
  'CustomerComplaint',
  z.object({
    id: z.uuid(),
    orderId: z.uuid().nullable(),
    category: z.enum(COMPLAINT_CATEGORIES),
    status: z.enum(COMPLAINT_STATUSES),
    photoCount: z.number().int(),
    createdAt: z.iso.datetime(),
    resolvedAt: z.iso.datetime().nullable(),
  }),
);

const caller = {
  401: problemResponse('UNAUTHORIZED (no customer session or guest checkout cookie)'),
  404: problemResponse('NOT_FOUND (not your order)'),
};

registry.registerPath({
  method: 'get',
  path: '/api/v1/orders/{orderId}/complaints',
  tags: ['Checkout'],
  summary: 'My problem reports about an order',
  description:
    'The signed-in customer of the order, or the guest of its checkout. Status only: support notes stay internal.',
  request: { params: cv.customerComplaintParams },
  responses: {
    200: {
      description: 'Reports, newest first',
      content: {
        'application/json': { schema: z.object({ items: z.array(CustomerComplaintSchema) }) },
      },
    },
    ...caller,
  },
});

registry.registerPath({
  method: 'post',
  path: '/api/v1/orders/{orderId}/complaints',
  tags: ['Checkout'],
  summary: 'Report a problem with an order',
  description: `Opens a support case (admin complaints, \`source: customer\`) linked to the order, checkout, customer and restaurant. Up to ${CUSTOMER_COMPLAINT_WINDOW_DAYS} days after the order; one open report per order; message 10–${COMPLAINT_MESSAGE_MAX} characters; ${CUSTOMER_COMPLAINT_RATE_LIMIT.points} reports per hour per customer or guest phone. Up to ${COMPLAINT_PHOTOS_MAX} photos (\`photoIds\`), uploaded first with …/complaints/photos.`,
  request: {
    params: cv.customerComplaintParams,
    body: { content: { 'application/json': { schema: cv.customerComplaintBody } } },
  },
  responses: {
    201: {
      description: 'Reported',
      content: { 'application/json': { schema: CustomerComplaintSchema } },
    },
    400: problemResponse('VALIDATION_FAILED, PHOTO_NOT_USABLE'),
    ...caller,
    409: problemResponse('COMPLAINT_ALREADY_OPEN, COMPLAINT_WINDOW_CLOSED, ORDER_NOT_REPORTABLE'),
    429: problemResponse('RATE_LIMITED'),
  },
});

registry.registerPath({
  method: 'post',
  path: '/api/v1/orders/{orderId}/complaints/photos',
  tags: ['Checkout'],
  summary: 'Start uploading a photo of a problem (F32)',
  description:
    'POST multipart/form-data to `upload.url` with every field of `upload.fields` first and the file last (field name `file`), then call …/complete, then name the id in `photoIds` of the report. The photo is private: only support sees it. JPEG, PNG, WebP or HEIC up to 10 MB; not used within 24 hours = deleted.',
  request: {
    params: cv.customerComplaintParams,
    body: { content: { 'application/json': { schema: cv.complaintPhotoBody } } },
  },
  responses: {
    201: {
      description: 'Upload slot',
      content: {
        'application/json': {
          schema: z.object({
            id: z.uuid(),
            upload: z.object({
              url: z.string(),
              fields: z.record(z.string(), z.string()),
              expiresAt: z.iso.datetime(),
            }),
          }),
        },
      },
    },
    400: problemResponse('VALIDATION_FAILED, FILE_TOO_LARGE'),
    ...caller,
    409: problemResponse('COMPLAINT_WINDOW_CLOSED, ORDER_NOT_REPORTABLE'),
    429: problemResponse('RATE_LIMITED'),
    503: problemResponse('STORAGE_NOT_CONFIGURED'),
  },
});

registry.registerPath({
  method: 'post',
  path: '/api/v1/orders/{orderId}/complaints/photos/{photoId}/complete',
  tags: ['Checkout'],
  summary: 'The photo is uploaded (idempotent)',
  request: { params: cv.complaintPhotoParams },
  responses: {
    200: {
      description: 'Processing or ready',
      content: {
        'application/json': {
          schema: z.object({ id: z.uuid(), status: z.enum(MEDIA_STATUSES) }),
        },
      },
    },
    ...caller,
    409: problemResponse('UPLOAD_MISSING'),
  },
});

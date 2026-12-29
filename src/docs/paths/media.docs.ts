import { z } from 'zod';
import { MEDIA_PURPOSES } from '../../config/media.js';
import { MEDIA_STATUSES } from '../../models/media.js';
import { presignBody } from '../../validators/media.validators.js';
import { problemResponse, registry } from '../registry.js';
import { json, restaurantParams, route, tenantErrors } from './merchant.docs.js';
import { ImageSchema } from './restaurant.docs.js';

export const MediaSchema = registry.register(
  'Media',
  z.object({
    id: z.uuid(),
    purpose: z.enum(MEDIA_PURPOSES),
    status: z.enum(MEDIA_STATUSES),
    failureReason: z.string().nullable().openapi({
      description:
        'UNSUPPORTED_FORMAT, CORRUPT_IMAGE, FILE_TOO_LARGE, IMAGE_TOO_LARGE, IMAGE_TOO_SMALL, PROCESSING_TIMEOUT, UPLOAD_MISSING, PROCESSING_ERROR',
    }),
    width: z.number().int().nullable(),
    height: z.number().int().nullable(),
    variants: ImageSchema,
    attached: z.boolean(),
    createdAt: z.string(),
  }),
);

export const UploadSlotSchema = registry.register(
  'UploadSlot',
  z.object({
    media: MediaSchema,
    upload: z.object({
      url: z.string(),
      fields: z.record(z.string(), z.string()),
      expiresAt: z.string(),
    }),
  }),
);

const mediaParams = restaurantParams.extend({ mediaId: z.uuid() });
const notFound = { 404: problemResponse('NOT_FOUND') };

registry.registerPath({
  ...route('media.presign'),
  summary: 'Start an image upload: returns a presigned POST straight to storage',
  description:
    'POST multipart/form-data to `upload.url` with every field of `upload.fields` first and the file last (field name `file`). ' +
    'The policy enforces the content type and at most 10 MB; it expires after 10 minutes. ' +
    'Logo/cover need restaurant.write, menu and combo images menu.write. Then call …/complete.',
  request: { params: restaurantParams, body: json(presignBody) },
  responses: {
    201: {
      description: 'Upload slot',
      ...json(UploadSlotSchema),
    },
    400: problemResponse('VALIDATION_FAILED, FILE_TOO_LARGE'),
    429: problemResponse('RATE_LIMITED'),
    503: problemResponse('STORAGE_NOT_CONFIGURED'),
    ...notFound,
    ...tenantErrors,
  },
});

registry.registerPath({
  ...route('media.complete'),
  summary: 'The file is uploaded: start processing (idempotent)',
  request: { params: mediaParams },
  responses: {
    202: { description: 'Processing', ...json(MediaSchema) },
    200: { description: 'Already processed (ready or failed)', ...json(MediaSchema) },
    409: problemResponse('UPLOAD_MISSING'),
    ...notFound,
    ...tenantErrors,
  },
});

registry.registerPath({
  ...route('media.get'),
  summary: 'Upload status and variant URLs (poll until ready or failed)',
  request: { params: mediaParams },
  responses: { 200: { description: 'Upload', ...json(MediaSchema) }, ...notFound, ...tenantErrors },
});

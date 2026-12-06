import { z } from 'zod';
import { MEDIA_PURPOSES, UPLOAD_CONTENT_TYPES } from '../config/media.js';

export const presignBody = z.object({
  purpose: z.enum(MEDIA_PURPOSES),
  contentType: z.enum(UPLOAD_CONTENT_TYPES),
  /** Declared size in bytes; the storage policy enforces the real limit. */
  size: z.number().int().min(1),
});

export const mediaParams = z.object({ mediaId: z.uuid() });

export type PresignBody = z.infer<typeof presignBody>;

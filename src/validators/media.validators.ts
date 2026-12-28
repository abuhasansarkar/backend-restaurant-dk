import { z } from 'zod';
import {
  PLATFORM_MEDIA_PURPOSES,
  RESTAURANT_MEDIA_PURPOSES,
  UPLOAD_CONTENT_TYPES,
} from '../config/media.js';

export const presignBody = z.object({
  purpose: z.enum(RESTAURANT_MEDIA_PURPOSES),
  contentType: z.enum(UPLOAD_CONTENT_TYPES),
  /** Declared size in bytes; the storage policy enforces the real limit. */
  size: z.number().int().min(1),
});

/** Images of the platform itself (super admins). */
export const platformPresignBody = presignBody.extend({
  purpose: z.enum(PLATFORM_MEDIA_PURPOSES),
});

export const mediaParams = z.object({ mediaId: z.uuid() });

export type PresignBody = z.infer<typeof presignBody>;
export type PlatformPresignBody = z.infer<typeof platformPresignBody>;

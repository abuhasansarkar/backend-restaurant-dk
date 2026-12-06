/** F07 upload and image settings. */

export const MEDIA_PURPOSES = ['logo', 'cover', 'menu_item'] as const;
export type MediaPurpose = (typeof MEDIA_PURPOSES)[number];

/** Accepted upload types; HEIC/HEIF is converted (if the sharp build can decode it). */
export const UPLOAD_CONTENT_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif',
] as const;
export type UploadContentType = (typeof UPLOAD_CONTENT_TYPES)[number];

export const UPLOAD_MAX_BYTES = 10 * 1024 * 1024;
export const PRESIGN_EXPIRES_SECONDS = 10 * 60;
/** Decompression-bomb guard: larger images are rejected before decoding. */
export const MAX_INPUT_PIXELS = 50_000_000;
export const MIN_IMAGE_SIDE = 64;
export const PROCESSING_TIMEOUT_MS = 60_000;

/** Longest side in pixels. `full` also gets a JPEG fallback. */
export const IMAGE_VARIANTS = { thumb: 160, card: 480, full: 1200 } as const;
export type ImageVariantName = keyof typeof IMAGE_VARIANTS;

/** Unattached uploads are deleted after this; originals of processed images after ORIGINAL_RETENTION. */
export const ORPHAN_AFTER_MS = 24 * 3600 * 1000;
export const ORIGINAL_RETENTION_MS = 7 * 24 * 3600 * 1000;

/** Variants never change (new upload = new key), so the CDN may cache them forever. */
export const VARIANT_CACHE_CONTROL = 'public, max-age=31536000, immutable';

export const originalKey = (restaurantId: string, mediaId: string) =>
  `originals/${restaurantId}/${mediaId}`;
export const variantKey = (mediaId: string, variant: string, ext: string) =>
  `public/media/${mediaId}/${variant}.${ext}`;

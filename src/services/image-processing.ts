import { and, eq } from 'drizzle-orm';
import sharp from 'sharp';
import type { Db } from '../config/db.js';
import {
  imageVariantsFor,
  MAX_INPUT_PIXELS,
  MIN_IMAGE_SIDE,
  PROCESSING_TIMEOUT_MS,
  UPLOAD_MAX_BYTES,
  COMPLAINT_MEDIA_PURPOSE,
  PRIVATE_VARIANT_CACHE_CONTROL,
  VARIANT_CACHE_CONTROL,
  variantFolder,
  variantKey,
  type MediaPurpose,
} from '../config/media.js';
import { ObjectTooLargeError, type ObjectStorage } from '../integrations/storage/object-storage.js';
import { media, type MediaVariant, type MediaVariants } from '../models/media.js';

/** Why an image was refused; stored as `failure_reason`. Retrying will not help. */
export type MediaRejectionCode =
  | 'UNSUPPORTED_FORMAT'
  | 'CORRUPT_IMAGE'
  | 'FILE_TOO_LARGE'
  | 'IMAGE_TOO_LARGE'
  | 'IMAGE_TOO_SMALL'
  | 'PROCESSING_TIMEOUT'
  | 'UPLOAD_MISSING';

export class MediaRejection extends Error {
  constructor(public readonly code: MediaRejectionCode) {
    super(code);
    this.name = 'MediaRejection';
  }
}

export type DetectedFormat = 'jpeg' | 'png' | 'webp' | 'heic' | 'avif';

/** File type from the magic bytes; the extension and declared content type are never trusted. */
export function detectFormat(buf: Buffer): DetectedFormat | null {
  if (buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return 'png';
  }
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') {
    return 'webp';
  }
  // ISO-BMFF: size(4) "ftyp" brand(4)
  if (buf.toString('latin1', 4, 8) === 'ftyp') {
    const brand = buf.toString('latin1', 8, 12);
    if (brand === 'avif' || brand === 'avis') return 'avif';
    if (['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1'].includes(brand)) {
      return 'heic';
    }
  }
  return null;
}

const ALLOWED_FORMATS: ReadonlySet<DetectedFormat> = new Set(['jpeg', 'png', 'webp', 'heic']);

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new MediaRejection('PROCESSING_TIMEOUT')), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export interface ProcessedImage {
  width: number;
  height: number;
  variants: MediaVariants;
  /** Encoded files to upload, keyed by storage key. */
  files: Map<string, { body: Buffer; contentType: string }>;
}

/**
 * Validates and converts one image: auto-rotate from EXIF, strip all metadata (EXIF/GPS/XMP),
 * resize to the variant sizes (never enlarging), encode WebP + AVIF (+ JPEG for `full`).
 * `folder`: where the encoded files go (`variantFolder`).
 */
export async function processImage(
  folder: string,
  input: Buffer,
  timeoutMs = PROCESSING_TIMEOUT_MS,
  purpose: MediaPurpose = 'menu_item',
): Promise<ProcessedImage> {
  if (input.length > UPLOAD_MAX_BYTES) throw new MediaRejection('FILE_TOO_LARGE');
  const format = detectFormat(input);
  if (!format || !ALLOWED_FORMATS.has(format)) throw new MediaRejection('UNSUPPORTED_FORMAT');

  const open = () =>
    sharp(input, { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'error', autoOrient: true });

  let width: number;
  let height: number;
  try {
    const meta = await open().metadata();
    width = meta.autoOrient?.width ?? meta.width;
    height = meta.autoOrient?.height ?? meta.height;
  } catch (err) {
    const message = String((err as Error).message);
    if (/pixel limit/i.test(message)) throw new MediaRejection('IMAGE_TOO_LARGE');
    // The prebuilt sharp has no HEVC decoder: iPhone HEIC photos cannot be read.
    if (format === 'heic') throw new MediaRejection('UNSUPPORTED_FORMAT');
    throw new MediaRejection('CORRUPT_IMAGE');
  }
  if (width * height > MAX_INPUT_PIXELS) throw new MediaRejection('IMAGE_TOO_LARGE');
  if (Math.min(width, height) < MIN_IMAGE_SIDE) throw new MediaRejection('IMAGE_TOO_SMALL');

  const run = async (): Promise<ProcessedImage> => {
    const files: ProcessedImage['files'] = new Map();
    const variants: MediaVariants = {};
    for (const [name, size] of Object.entries(imageVariantsFor(purpose))) {
      const resized = () =>
        open().resize({ width: size, height: size, fit: 'inside', withoutEnlargement: true });
      const encode = async (ext: 'webp' | 'avif' | 'jpeg') => {
        const pipeline =
          ext === 'webp'
            ? resized().webp({ quality: 78 })
            : ext === 'avif'
              ? resized().avif({ quality: 50, effort: 4 })
              : resized().jpeg({ quality: 80, mozjpeg: true });
        const { data, info } = await pipeline.toBuffer({ resolveWithObject: true });
        const key = variantKey(folder, name, ext === 'jpeg' ? 'jpg' : ext);
        files.set(key, { body: data, contentType: `image/${ext}` });
        return { key, bytes: data.length, width: info.width, height: info.height };
      };
      const webp = await encode('webp');
      const avif = await encode('avif');
      const variant: MediaVariant = {
        width: webp.width,
        height: webp.height,
        webp: { key: webp.key, bytes: webp.bytes },
        avif: { key: avif.key, bytes: avif.bytes },
      };
      if (name === 'full') {
        const jpeg = await encode('jpeg');
        variant.jpeg = { key: jpeg.key, bytes: jpeg.bytes };
      }
      variants[name] = variant;
    }
    return { width, height, variants, files };
  };

  try {
    return await withTimeout(run(), timeoutMs);
  } catch (err) {
    if (err instanceof MediaRejection) throw err;
    throw new MediaRejection('CORRUPT_IMAGE');
  }
}

export interface ProcessMediaDeps {
  db: Db;
  storage: ObjectStorage;
}

/**
 * The `image-processing` job (F07 §7). Idempotent: only media in status `processing` is handled.
 * Rejections mark the media `failed`; storage/database errors are thrown so the job is retried.
 */
export async function processMedia(
  deps: ProcessMediaDeps,
  mediaId: string,
  opts: { timeoutMs?: number } = {},
): Promise<'ready' | 'failed' | 'skipped'> {
  const [row] = await deps.db.select().from(media).where(eq(media.id, mediaId)).limit(1);
  if (!row || row.status !== 'processing') return 'skipped';

  const markFailed = async (code: MediaRejectionCode) => {
    await deps.db
      .update(media)
      .set({ status: 'failed', failureReason: code, processedAt: new Date() })
      .where(and(eq(media.id, mediaId), eq(media.status, 'processing')));
    return 'failed' as const;
  };

  let input: Buffer;
  try {
    input = await deps.storage.get(row.originalKey, UPLOAD_MAX_BYTES);
  } catch (err) {
    if (err instanceof ObjectTooLargeError) return markFailed('FILE_TOO_LARGE');
    const name = (err as { name?: string }).name;
    if (name === 'NoSuchKey' || name === 'NotFound') return markFailed('UPLOAD_MISSING');
    throw err;
  }

  let result: ProcessedImage;
  try {
    const folder = variantFolder(row.originalKey, row.purpose);
    result = await processImage(folder, input, opts.timeoutMs, row.purpose);
  } catch (err) {
    if (err instanceof MediaRejection) return markFailed(err.code);
    throw err;
  }

  const cacheControl =
    row.purpose === COMPLAINT_MEDIA_PURPOSE ? PRIVATE_VARIANT_CACHE_CONTROL : VARIANT_CACHE_CONTROL;
  for (const [key, file] of result.files) {
    await deps.storage.put(key, file.body, file.contentType, cacheControl);
  }
  await deps.db
    .update(media)
    .set({
      status: 'ready',
      width: result.width,
      height: result.height,
      variants: result.variants,
      failureReason: null,
      processedAt: new Date(),
    })
    .where(and(eq(media.id, mediaId), eq(media.status, 'processing')));
  return 'ready';
}

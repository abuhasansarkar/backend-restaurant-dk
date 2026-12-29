import type { Readable } from 'node:stream';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { PUBLIC_PREFIX } from '../../config/media.js';
import { AppError } from '../../utils/errors.js';

export interface PresignedUpload {
  url: string;
  method: 'PUT';
  /** To send exactly like this: they are part of the signature. */
  headers: Record<string, string>;
}

export interface PresignUploadInput {
  key: string;
  contentType: string;
  expiresSeconds: number;
}

/** The stored file is larger than the caller is willing to read. */
export class ObjectTooLargeError extends Error {
  constructor(
    readonly key: string,
    readonly size: number,
  ) {
    super(`${key} is ${size} bytes`);
    this.name = 'ObjectTooLarge';
  }
}

/**
 * S3-compatible object storage (F07): Cloudflare R2, AWS S3, or MinIO locally. Only keys under
 * `public/` are served (through the CDN at `publicBaseUrl`).
 *
 * Uploads are a signed PUT, which every store has (R2 has no presigned POST). It fixes the key and
 * the type but not the size, so whoever uses an upload checks its size first (`head`, `get`).
 */
export interface ObjectStorage {
  presignUpload(input: PresignUploadInput): Promise<PresignedUpload>;
  head(key: string): Promise<{ size: number; contentType: string | undefined } | null>;
  /** With `maxBytes` a larger file is refused (`ObjectTooLargeError`) before it is read. */
  get(key: string, maxBytes?: number): Promise<Buffer>;
  put(key: string, body: Buffer, contentType: string, cacheControl?: string): Promise<void>;
  delete(keys: string[]): Promise<void>;
  publicUrl(key: string): string;
}

export interface S3StorageConfig {
  /** Private: originals and complaint photos. */
  bucket: string;
  /**
   * A second bucket for everything under `public/`. Required where a bucket is public as a whole
   * (R2); without it the store must open `public/*` of the one bucket only.
   */
  publicBucket?: string;
  region: string;
  endpoint?: string;
  forcePathStyle: boolean;
  accessKeyId?: string;
  secretAccessKey?: string;
  publicBaseUrl: string;
}

const isNotFound = (err: unknown) => {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
  return e.name === 'NotFound' || e.name === 'NoSuchKey' || e.$metadata?.httpStatusCode === 404;
};

export class S3ObjectStorage implements ObjectStorage {
  readonly client: S3Client;

  constructor(private readonly config: S3StorageConfig) {
    this.client = new S3Client({
      region: config.region,
      endpoint: config.endpoint,
      forcePathStyle: config.forcePathStyle,
      // Without explicit keys the SDK's default chain applies (env, IAM role, …).
      credentials:
        config.accessKeyId && config.secretAccessKey
          ? { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey }
          : undefined,
      // Only checksum when the operation requires it (some S3-compatible stores reject the new defaults).
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    });
  }

  get bucket() {
    return this.config.bucket;
  }
  get publicBucket() {
    return this.config.publicBucket ?? this.config.bucket;
  }

  private at(key: string) {
    return {
      Bucket: key.startsWith(PUBLIC_PREFIX) ? this.publicBucket : this.bucket,
      Key: key,
    };
  }

  async presignUpload(input: PresignUploadInput): Promise<PresignedUpload> {
    const url = await getSignedUrl(
      this.client,
      new PutObjectCommand({ ...this.at(input.key), ContentType: input.contentType }),
      { expiresIn: input.expiresSeconds, signableHeaders: new Set(['content-type']) },
    );
    return { url, method: 'PUT', headers: { 'Content-Type': input.contentType } };
  }

  async head(key: string) {
    try {
      const res = await this.client.send(new HeadObjectCommand(this.at(key)));
      return { size: res.ContentLength ?? 0, contentType: res.ContentType };
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  async get(key: string, maxBytes = Infinity): Promise<Buffer> {
    const res = await this.client.send(new GetObjectCommand(this.at(key)));
    if ((res.ContentLength ?? 0) > maxBytes) {
      (res.Body as Readable).destroy();
      throw new ObjectTooLargeError(key, res.ContentLength!);
    }
    return Buffer.from(await res.Body!.transformToByteArray());
  }

  async put(key: string, body: Buffer, contentType: string, cacheControl?: string) {
    await this.client.send(
      new PutObjectCommand({
        ...this.at(key),
        Body: body,
        ContentType: contentType,
        CacheControl: cacheControl,
      }),
    );
  }

  async delete(keys: string[]) {
    // One by one: a delete of many needs a checksum header that not every store accepts.
    for (let i = 0; i < keys.length; i += 20) {
      await Promise.all(
        keys.slice(i, i + 20).map((key) => this.client.send(new DeleteObjectCommand(this.at(key)))),
      );
    }
  }

  publicUrl(key: string) {
    return `${this.config.publicBaseUrl.replace(/\/$/, '')}/${key}`;
  }
}

/** In-memory storage for tests. The upload URL cannot be used; it ends with the key. */
export class MemoryObjectStorage implements ObjectStorage {
  readonly objects = new Map<
    string,
    { body: Buffer; contentType: string; cacheControl?: string }
  >();

  async presignUpload(input: PresignUploadInput): Promise<PresignedUpload> {
    return {
      url: `https://storage.invalid/${input.key}`,
      method: 'PUT',
      headers: { 'Content-Type': input.contentType },
    };
  }

  async head(key: string) {
    const o = this.objects.get(key);
    return o ? { size: o.body.length, contentType: o.contentType } : null;
  }

  async get(key: string, maxBytes = Infinity) {
    const o = this.objects.get(key);
    if (!o) throw Object.assign(new Error(`NoSuchKey: ${key}`), { name: 'NoSuchKey' });
    if (o.body.length > maxBytes) throw new ObjectTooLargeError(key, o.body.length);
    return o.body;
  }

  async put(key: string, body: Buffer, contentType: string, cacheControl?: string) {
    this.objects.set(key, { body, contentType, cacheControl });
  }

  async delete(keys: string[]) {
    for (const k of keys) this.objects.delete(k);
  }

  publicUrl(key: string) {
    return `https://cdn.invalid/${key}`;
  }
}

/** Used when no bucket is configured (local backend-only development): uploads answer 503. */
export class UnconfiguredStorage implements ObjectStorage {
  private fail(): never {
    throw new AppError('STORAGE_NOT_CONFIGURED', 503, 'File storage is not configured');
  }
  presignUpload = async () => this.fail();
  head = async () => this.fail();
  get = async () => this.fail();
  put = async () => this.fail();
  delete = async () => this.fail();
  publicUrl(key: string) {
    return `/media-unavailable/${key}`;
  }
}

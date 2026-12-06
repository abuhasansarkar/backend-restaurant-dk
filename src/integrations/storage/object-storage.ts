import {
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { createPresignedPost } from '@aws-sdk/s3-presigned-post';
import { AppError } from '../../utils/errors.js';

export interface PresignedPost {
  url: string;
  /** Form fields to send before the file field (the policy enforces type and size). */
  fields: Record<string, string>;
}

export interface PresignPostInput {
  key: string;
  contentType: string;
  maxBytes: number;
  expiresSeconds: number;
}

/**
 * S3-compatible object storage (F07). Private bucket; only keys under `public/` are served
 * (through the CDN at `publicBaseUrl`).
 */
export interface ObjectStorage {
  presignPost(input: PresignPostInput): Promise<PresignedPost>;
  head(key: string): Promise<{ size: number; contentType: string | undefined } | null>;
  get(key: string): Promise<Buffer>;
  put(key: string, body: Buffer, contentType: string, cacheControl?: string): Promise<void>;
  delete(keys: string[]): Promise<void>;
  publicUrl(key: string): string;
}

export interface S3StorageConfig {
  bucket: string;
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

  async presignPost(input: PresignPostInput): Promise<PresignedPost> {
    const { url, fields } = await createPresignedPost(this.client, {
      Bucket: this.config.bucket,
      Key: input.key,
      Conditions: [
        ['content-length-range', 1, input.maxBytes],
        ['eq', '$Content-Type', input.contentType],
      ],
      Fields: { 'Content-Type': input.contentType },
      Expires: input.expiresSeconds,
    });
    return { url, fields };
  }

  async head(key: string) {
    try {
      const res = await this.client.send(
        new HeadObjectCommand({ Bucket: this.config.bucket, Key: key }),
      );
      return { size: res.ContentLength ?? 0, contentType: res.ContentType };
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  async get(key: string): Promise<Buffer> {
    const res = await this.client.send(
      new GetObjectCommand({ Bucket: this.config.bucket, Key: key }),
    );
    return Buffer.from(await res.Body!.transformToByteArray());
  }

  async put(key: string, body: Buffer, contentType: string, cacheControl?: string) {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.config.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
        CacheControl: cacheControl,
      }),
    );
  }

  async delete(keys: string[]) {
    for (let i = 0; i < keys.length; i += 1000) {
      const chunk = keys.slice(i, i + 1000);
      if (chunk.length === 0) continue;
      await this.client.send(
        new DeleteObjectsCommand({
          Bucket: this.config.bucket,
          Delete: { Objects: chunk.map((Key) => ({ Key })), Quiet: true },
        }),
      );
    }
  }

  publicUrl(key: string) {
    return `${this.config.publicBaseUrl.replace(/\/$/, '')}/${key}`;
  }
}

/** In-memory storage for unit tests. presignPost returns a URL that cannot be used. */
export class MemoryObjectStorage implements ObjectStorage {
  readonly objects = new Map<
    string,
    { body: Buffer; contentType: string; cacheControl?: string }
  >();

  async presignPost(input: PresignPostInput): Promise<PresignedPost> {
    return {
      url: 'https://storage.invalid/upload',
      fields: { key: input.key, 'Content-Type': input.contentType },
    };
  }

  async head(key: string) {
    const o = this.objects.get(key);
    return o ? { size: o.body.length, contentType: o.contentType } : null;
  }

  async get(key: string) {
    const o = this.objects.get(key);
    if (!o) throw Object.assign(new Error(`NoSuchKey: ${key}`), { name: 'NoSuchKey' });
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
  presignPost = async () => this.fail();
  head = async () => this.fail();
  get = async () => this.fail();
  put = async () => this.fail();
  delete = async () => this.fail();
  publicUrl(key: string) {
    return `/media-unavailable/${key}`;
  }
}

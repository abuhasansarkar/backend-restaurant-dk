import 'dotenv/config';
import { loadEnv } from '../../config/env.js';
import { createObjectStorage } from '../../config/providers.js';
import { setupBucket } from '../../integrations/storage/bucket-setup.js';
import { S3ObjectStorage } from '../../integrations/storage/object-storage.js';

/* eslint-disable no-console -- CLI output */

/** npm run storage:setup — prepares the local (MinIO) bucket. Not for production buckets. */
const env = loadEnv();
if (env.NODE_ENV === 'production') {
  console.error('Configure production buckets in infrastructure, not with this script.');
  process.exit(1);
}
const storage = createObjectStorage(env);
if (!(storage instanceof S3ObjectStorage)) {
  console.error('S3_BUCKET and MEDIA_PUBLIC_BASE_URL must be set.');
  process.exit(1);
}
const done = await setupBucket(storage, env.CORS_ORIGINS);
console.log(`Bucket "${env.S3_BUCKET}" ready (${done.join(', ')}).`);

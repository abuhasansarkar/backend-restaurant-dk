import {
  CreateBucketCommand,
  HeadBucketCommand,
  PutBucketCorsCommand,
  PutBucketLifecycleConfigurationCommand,
  PutBucketPolicyCommand,
} from '@aws-sdk/client-s3';
import type { S3ObjectStorage } from './object-storage.js';

/** The browser uploads with a signed PUT; `*` is not enough for R2, so the header is named. */
export const uploadCorsRules = (origins: string[]) => [
  {
    AllowedOrigins: origins,
    AllowedMethods: ['PUT'],
    AllowedHeaders: ['content-type'],
    MaxAgeSeconds: 3600,
  },
];

/**
 * Dev/test setup (F07 §12) for MinIO: the bucket (or both), public read for `public/*` only, CORS
 * for browser uploads and a lifecycle backstop for originals. In production this is set by hand,
 * see deploy/LAUNCH.md. Steps a store does not implement are skipped.
 */
export async function setupBucket(storage: S3ObjectStorage, corsOrigins: string[]) {
  const { client, bucket, publicBucket } = storage;
  const done: string[] = [];
  for (const Bucket of new Set([bucket, publicBucket])) {
    try {
      await client.send(new HeadBucketCommand({ Bucket }));
    } catch {
      await client.send(new CreateBucketCommand({ Bucket }));
      done.push(`created ${Bucket}`);
    }
  }
  await client.send(
    new PutBucketPolicyCommand({
      Bucket: publicBucket,
      Policy: JSON.stringify({
        Version: '2012-10-17',
        Statement: [
          {
            Sid: 'PublicVariantsOnly',
            Effect: 'Allow',
            Principal: '*',
            Action: ['s3:GetObject'],
            Resource: [`arn:aws:s3:::${publicBucket}/public/*`],
          },
        ],
      }),
    }),
  );
  done.push('policy');
  const optional = async (name: string, run: () => Promise<unknown>) => {
    try {
      await run();
      done.push(name);
    } catch (err) {
      const code = (err as { name?: string }).name;
      if (code !== 'NotImplemented' && code !== 'MalformedXML') throw err;
    }
  };
  await optional('cors', () =>
    client.send(
      new PutBucketCorsCommand({
        Bucket: bucket,
        CORSConfiguration: { CORSRules: uploadCorsRules(corsOrigins) },
      }),
    ),
  );
  await optional('lifecycle', () =>
    client.send(
      new PutBucketLifecycleConfigurationCommand({
        Bucket: bucket,
        LifecycleConfiguration: {
          Rules: [
            {
              ID: 'originals-backstop',
              Status: 'Enabled',
              Filter: { Prefix: 'originals/' },
              Expiration: { Days: 30 },
            },
          ],
        },
      }),
    ),
  );
  return done;
}

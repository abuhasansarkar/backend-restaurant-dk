import {
  CreateBucketCommand,
  HeadBucketCommand,
  PutBucketCorsCommand,
  PutBucketLifecycleConfigurationCommand,
  PutBucketPolicyCommand,
} from '@aws-sdk/client-s3';
import type { S3ObjectStorage } from './object-storage.js';

/**
 * Dev/test bucket setup (F07 §12): bucket, public read for `public/*` only, CORS for browser
 * uploads, and a lifecycle backstop for originals. Production buckets are configured in infra;
 * this mirrors that configuration. Steps a store does not implement are skipped.
 */
export async function setupBucket(storage: S3ObjectStorage, corsOrigins: string[]) {
  const { client, bucket } = storage;
  const done: string[] = [];
  try {
    await client.send(new HeadBucketCommand({ Bucket: bucket }));
  } catch {
    await client.send(new CreateBucketCommand({ Bucket: bucket }));
    done.push('created');
  }
  await client.send(
    new PutBucketPolicyCommand({
      Bucket: bucket,
      Policy: JSON.stringify({
        Version: '2012-10-17',
        Statement: [
          {
            Sid: 'PublicVariantsOnly',
            Effect: 'Allow',
            Principal: '*',
            Action: ['s3:GetObject'],
            Resource: [`arn:aws:s3:::${bucket}/public/*`],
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
        CORSConfiguration: {
          CORSRules: [
            {
              AllowedOrigins: corsOrigins,
              AllowedMethods: ['POST'],
              AllowedHeaders: ['*'],
              MaxAgeSeconds: 3600,
            },
            {
              AllowedOrigins: ['*'],
              AllowedMethods: ['GET'],
              AllowedHeaders: ['*'],
              MaxAgeSeconds: 86400,
            },
          ],
        },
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

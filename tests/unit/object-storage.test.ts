import { describe, expect, it } from 'vitest';
import { createObjectStorage } from '../../src/config/providers.js';
import type { S3ObjectStorage } from '../../src/integrations/storage/object-storage.js';

describe('Cloudflare R2', () => {
  const storage = createObjectStorage({
    S3_BUCKET: 'dk-private',
    S3_PUBLIC_BUCKET: 'dk-media',
    S3_REGION: 'eu-north-1',
    S3_ENDPOINT: 'https://account.eu.r2.cloudflarestorage.com',
    S3_FORCE_PATH_STYLE: false,
    S3_ACCESS_KEY_ID: 'id',
    S3_SECRET_ACCESS_KEY: 'secret',
    MEDIA_PUBLIC_BASE_URL: 'https://media.example.dk/',
  }) as S3ObjectStorage;
  const sign = async (key: string) =>
    new URL(
      (await storage.presignUpload({ key, contentType: 'image/png', expiresSeconds: 600 })).url,
    );

  it('signs uploads for the private bucket the way R2 asks for', async () => {
    const url = await sign('originals/restaurants/pizza-1/logo/x');
    expect(url.origin).toBe('https://account.eu.r2.cloudflarestorage.com');
    expect(url.pathname).toBe('/dk-private/originals/restaurants/pizza-1/logo/x');
    const query = Object.fromEntries(url.searchParams);
    expect(query['X-Amz-Credential']).toMatch(/\/auto\/s3\/aws4_request$/);
    expect(query['X-Amz-Expires']).toBe('600');
    // The type is signed; a checksum of the (still unknown) file must not be asked for.
    expect(query['X-Amz-SignedHeaders']).toBe('content-type;host');
    expect(Object.keys(query).filter((k) => /checksum/i.test(k))).toEqual([]);
  });

  it('puts only public/ in the public bucket, and links to the media domain', async () => {
    expect((await sign('public/a.webp')).pathname).toBe('/dk-media/public/a.webp');
    expect((await sign('private/a.webp')).pathname).toBe('/dk-private/private/a.webp');
    expect(storage.publicUrl('public/a.webp')).toBe('https://media.example.dk/public/a.webp');
  });
});

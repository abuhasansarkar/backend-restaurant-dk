import sharp from 'sharp';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  detectFormat,
  MediaRejection,
  processImage,
  type MediaRejectionCode,
} from '../../src/services/image-processing.js';
import { imageView } from '../../src/views/media.view.js';

/** A noisy "phone photo" with EXIF orientation 6 (rotated) and GPS; noise keeps it big. */
async function phonePhoto(width = 4032, height = 3024, quality = 90) {
  const raw = Buffer.alloc(width * height * 3);
  let seed = 42;
  for (let i = 0; i < raw.length; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    raw[i] = ((i % (width * 3)) / 12 + (seed % 70)) & 255;
  }
  return sharp(raw, { raw: { width, height, channels: 3 } })
    .withMetadata({ orientation: 6 })
    .withExifMerge({
      IFD0: { Make: 'PhoneMaker', Model: 'X1' },
      IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '55/1 40/1 34/1' },
    })
    .jpeg({ quality })
    .toBuffer();
}

const expectRejection = async (promise: Promise<unknown>, code: MediaRejectionCode) => {
  const err = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(MediaRejection);
  expect((err as MediaRejection).code).toBe(code);
};

describe('detectFormat (magic bytes)', () => {
  it('recognises the allowed formats and nothing else', async () => {
    const solid = sharp({
      create: { width: 80, height: 80, channels: 3, background: '#c33' },
    });
    expect(detectFormat(await solid.clone().jpeg().toBuffer())).toBe('jpeg');
    expect(detectFormat(await solid.clone().png().toBuffer())).toBe('png');
    expect(detectFormat(await solid.clone().webp().toBuffer())).toBe('webp');
    expect(detectFormat(await solid.clone().avif().toBuffer())).toBe('avif');
    expect(detectFormat(Buffer.from('\0\0\0\x18ftypheic\0\0\0\0', 'latin1'))).toBe('heic');
    expect(detectFormat(Buffer.from('GIF89a........'))).toBeNull();
    expect(detectFormat(Buffer.from('%PDF-1.7 .......'))).toBeNull();
    expect(detectFormat(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeNull();
  });
});

describe('processImage', () => {
  let photo: Buffer;
  let result: Awaited<ReturnType<typeof processImage>>;
  beforeAll(async () => {
    photo = await phonePhoto();
    result = await processImage('public/restaurants/pizza-1/menu/m1', photo);
  }, 60_000);

  it('a ~6–10 MB phone photo becomes all variants, card < 120 KB (F07 §11)', () => {
    expect(photo.length).toBeGreaterThan(6 * 1024 * 1024);
    // Orientation 6 = rotated: the upright image is portrait.
    expect([result.width, result.height]).toEqual([3024, 4032]);
    expect(Object.keys(result.variants)).toEqual(['thumb', 'card', 'full']);
    expect(result.variants.thumb).toMatchObject({ width: 120, height: 160 });
    expect(result.variants.card).toMatchObject({ width: 360, height: 480 });
    expect(result.variants.full).toMatchObject({ width: 900, height: 1200 });
    expect(result.variants.full!.jpeg?.key).toBe('public/restaurants/pizza-1/menu/m1/full.jpg');
    expect(result.variants.card!.jpeg).toBeUndefined();
    expect(result.variants.card!.webp.bytes).toBeLessThan(120 * 1024);
    expect(result.variants.card!.avif.bytes).toBeLessThan(120 * 1024);
    expect(result.files.size).toBe(7);
  });

  it('strips EXIF/GPS and writes the right formats', async () => {
    expect((await sharp(photo).metadata()).exif).toBeDefined();
    for (const [key, file] of result.files) {
      const meta = await sharp(file.body).metadata();
      expect(meta.exif, key).toBeUndefined();
      expect(meta.orientation ?? 1, key).toBe(1);
      expect(file.contentType).toBe(`image/${meta.format === 'heif' ? 'avif' : meta.format}`);
    }
  });

  it('never enlarges small images', async () => {
    const small = await sharp({
      create: { width: 300, height: 200, channels: 3, background: '#2a6' },
    })
      .png()
      .toBuffer();
    const r = await processImage('m2', small);
    expect(r.variants.card).toMatchObject({ width: 300, height: 200 });
    expect(r.variants.full).toMatchObject({ width: 300, height: 200 });
    expect(r.variants.thumb).toMatchObject({ width: 160, height: 107 });
  });

  it('rejects bad input with a reason', async () => {
    await expectRejection(
      processImage('x', Buffer.from('GIF89a' + 'x'.repeat(100))),
      'UNSUPPORTED_FORMAT',
    );
    await expectRejection(
      processImage('x', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')),
      'UNSUPPORTED_FORMAT',
    );
    // HEIC that this sharp build cannot decode (or a broken one) is refused, not crashed on.
    await expectRejection(
      processImage(
        'x',
        Buffer.concat([
          Buffer.from('\0\0\0\x18ftypheic\0\0\0\0mif1heic', 'latin1'),
          Buffer.alloc(500),
        ]),
      ),
      'UNSUPPORTED_FORMAT',
    );
    const truncated = photo.subarray(0, 2000);
    await expectRejection(processImage('x', truncated), 'CORRUPT_IMAGE');
    await expectRejection(
      processImage('x', Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(1000, 7)])),
      'CORRUPT_IMAGE',
    );
    const tiny = await sharp({ create: { width: 40, height: 40, channels: 3, background: '#000' } })
      .png()
      .toBuffer();
    await expectRejection(processImage('x', tiny), 'IMAGE_TOO_SMALL');
    await expectRejection(processImage('x', Buffer.alloc(11 * 1024 * 1024)), 'FILE_TOO_LARGE');
  });

  it('refuses decompression bombs without decoding them', async () => {
    const bomb = await sharp({
      create: { width: 7200, height: 7200, channels: 3, background: '#fff' },
    })
      .png({ compressionLevel: 9 })
      .toBuffer();
    expect(bomb.length).toBeLessThan(1024 * 1024);
    await expectRejection(processImage('x', bomb), 'IMAGE_TOO_LARGE');
  }, 30_000);

  it('times out', async () => {
    await expectRejection(processImage('x', photo, 1), 'PROCESSING_TIMEOUT');
  });
});

describe('imageView', () => {
  it('maps keys to CDN URLs', () => {
    const view = imageView(
      {
        full: {
          width: 10,
          height: 5,
          webp: { key: 'public/a.webp', bytes: 1 },
          avif: { key: 'public/a.avif', bytes: 1 },
          jpeg: { key: 'public/a.jpg', bytes: 1 },
        },
      },
      (k) => `https://cdn.test/${k}`,
    );
    expect(view).toEqual({
      full: {
        width: 10,
        height: 5,
        webp: 'https://cdn.test/public/a.webp',
        avif: 'https://cdn.test/public/a.avif',
        jpeg: 'https://cdn.test/public/a.jpg',
      },
    });
    expect(imageView(null, String)).toBeNull();
  });
});

import { randomInt } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import type { Express } from 'express';
import request from 'supertest';
import sharp from 'sharp';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setupBucket } from '../../src/integrations/storage/bucket-setup.js';
import {
  S3ObjectStorage,
  type S3StorageConfig,
} from '../../src/integrations/storage/object-storage.js';
import { media } from '../../src/models/media.js';
import { merchants, restaurants, type StaffRole } from '../../src/models/merchants.js';
import { posDevices } from '../../src/models/onboarding.js';
import { outbox } from '../../src/models/platform.js';
import { auditLogs } from '../../src/models/audit.js';
import { menuCategories, menuItems } from '../../src/models/menu.js';
import { adminUsers, users, type AdminRole } from '../../src/models/users.js';
import { createAccessService } from '../../src/services/access.service.js';
import { processMedia } from '../../src/services/image-processing.js';
import { cleanupMedia } from '../../src/services/media.service.js';
import {
  createMembershipService,
  type MembershipService,
} from '../../src/services/membership.service.js';
import { createTokenService } from '../../src/services/token.service.js';
import { startTestInfra, testConfig, type TestInfra } from '../helpers/test-app.js';

const MINIO_IMAGE = 'alpine/minio:latest-release';
// Two buckets like in production: Cloudflare R2 can only open a bucket as a whole.
const BUCKET = 'test-private';
const PUBLIC_BUCKET = 'test-media';

let infra: TestInfra;
let minio: StartedTestContainer;
let storage: S3ObjectStorage;
let publicBase: string;
let privateBase: string;
let s3: S3StorageConfig;
let app: Express;
let memberships: MembershipService;
const tokens = createTokenService(testConfig().auth.accessTokenSecret);

beforeAll(async () => {
  [infra, minio] = await Promise.all([
    startTestInfra(),
    new GenericContainer(MINIO_IMAGE)
      .withCommand(['server', '/tmp/minio'])
      .withEnvironment({ MINIO_ROOT_USER: 'testkey', MINIO_ROOT_PASSWORD: 'testsecret123' })
      .withExposedPorts(9000)
      .withWaitStrategy(Wait.forLogMessage(/API: http/))
      .start(),
  ]);
  const endpoint = `http://${minio.getHost()}:${minio.getMappedPort(9000)}`;
  publicBase = `${endpoint}/${PUBLIC_BUCKET}`;
  privateBase = `${endpoint}/${BUCKET}`;
  s3 = {
    bucket: BUCKET,
    publicBucket: PUBLIC_BUCKET,
    region: 'eu-north-1',
    endpoint,
    forcePathStyle: true,
    accessKeyId: 'testkey',
    secretAccessKey: 'testsecret123',
    publicBaseUrl: publicBase,
  };
  storage = new S3ObjectStorage(s3);
  await setupBucket(storage, ['http://localhost:3000']);
  app = infra.makeApp({}, { storage });
  memberships = createMembershipService({
    db: infra.deps.db,
    access: createAccessService({ db: infra.deps.db, redis: infra.deps.redis }),
  });
}, 180_000);

afterAll(async () => {
  await Promise.all([infra?.stop(), minio?.stop()]);
});

// ---------- fixtures ----------

let seq = 0;

async function createUser(label: string) {
  const [user] = await infra.deps.db
    .insert(users)
    .values({ email: `${label}-${Date.now()}-${seq++}@example.dk`, firstName: label })
    .returning();
  return user!;
}

const bearer = async (userId: string) =>
  `Bearer ${await tokens.signAccess({ userId, sessionId: uuidv7(), mfa: false })}`;

async function fixture(name: string) {
  const [merchant] = await infra.deps.db
    .insert(merchants)
    .values({
      legalName: `${name} ApS`,
      cvr: String(randomInt(10_000_000, 99_999_999)),
      status: 'verified',
    })
    .returning();
  await infra.deps.db.insert(posDevices).values({
    merchantId: merchant!.id,
    provider: 'default',
    serialNo: `SN-UP-${seq++}`,
    invoiceNo: 'I',
    status: 'verified',
    matchResult: 'match',
  });
  const [r] = await infra.deps.db
    .insert(restaurants)
    .values({ merchantId: merchant!.id, name, slug: `upload-${seq++}` })
    .returning();
  const owner = await createUser(`${name}-owner`);
  await memberships.addMember({ merchantId: merchant!.id, userId: owner.id, isOwner: true });
  const staff = {} as Record<StaffRole, string>;
  for (const role of ['manager', 'cashier', 'kitchen'] as const) {
    const user = await createUser(`${name}-${role}`);
    await memberships.addMember({
      merchantId: merchant!.id,
      userId: user.id,
      roles: [{ restaurantId: r!.id, role }],
    });
    staff[role] = await bearer(user.id);
  }
  return {
    restaurant: r!,
    owner: await bearer(owner.id),
    staff,
    base: `/api/v1/merchant/restaurants/${r!.id}`,
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

const pngImage = (width = 900, height = 600) =>
  sharp({ create: { width, height, channels: 3, background: '#d2691e' } })
    .png()
    .toBuffer();

interface Upload {
  url: string;
  method: string;
  headers: Record<string, string>;
}
/** Sends the file the way the website and the app do: exactly as signed. */
const uploadTo = (upload: Upload, file: Buffer, headers = upload.headers) =>
  fetch(upload.url, { method: upload.method, headers, body: new Uint8Array(file) });

/** The restaurant's folder in the storage. */
const folderOf = (f: Fixture) => `${f.restaurant.slug}-${f.restaurant.id.slice(-8)}`;
const imageUrl = (f: Fixture, folder: string, id: string, file: string) =>
  `${publicBase}/public/restaurants/${folderOf(f)}/${folder}/${id}/${file}`;
const originalKeyOf = async (id: string) =>
  (await infra.deps.db.select().from(media).where(eq(media.id, id)))[0]!.originalKey;

async function presign(f: Fixture, body: object, auth = f.staff.manager) {
  return request(app).post(`${f.base}/uploads/presign`).set('Authorization', auth).send(body);
}

/** Presign → upload → complete → process. Returns the media id. */
async function readyImage(f: Fixture, purpose: string, file?: Buffer) {
  const body = file ?? (await pngImage());
  const res = await presign(f, { purpose, contentType: 'image/png', size: body.length });
  expect(res.status).toBe(201);
  expect((await uploadTo(res.body.upload, body)).status).toBe(200);
  const id = res.body.media.id as string;
  await request(app).post(`${f.base}/uploads/${id}/complete`).set('Authorization', f.staff.manager);
  await processMedia({ db: infra.deps.db, storage }, id);
  return id;
}

// ---------- tests ----------

describe('presign', () => {
  it('checks role, purpose permission, type and size', async () => {
    const f = await fixture('Presign Pizza');
    const body = { purpose: 'logo', contentType: 'image/jpeg', size: 500_000 };
    expect((await presign(f, body, f.staff.cashier)).status).toBe(403);
    expect((await presign(f, body, f.staff.kitchen)).status).toBe(403);
    expect((await presign(f, { ...body, contentType: 'image/gif' })).body.code).toBe(
      'VALIDATION_FAILED',
    );
    expect((await presign(f, { ...body, contentType: 'image/svg+xml' })).body.code).toBe(
      'VALIDATION_FAILED',
    );
    expect((await presign(f, { ...body, size: 11 * 1024 * 1024 })).body.code).toBe(
      'FILE_TOO_LARGE',
    );

    const res = await presign(f, body, f.owner);
    expect(res.status).toBe(201);
    expect(res.body.media).toMatchObject({ purpose: 'logo', status: 'pending', variants: null });
    const id = res.body.media.id as string;
    const key = `originals/restaurants/${folderOf(f)}/logo/${id}`;
    expect(await originalKeyOf(id)).toBe(key);
    expect(res.body.upload.url).toContain(`${privateBase}/${key}?`);
    expect(res.body.upload).toMatchObject({
      method: 'PUT',
      headers: { 'Content-Type': 'image/jpeg' },
    });
  });

  it('the signature fixes the file and its type; a too large file is refused and removed', async () => {
    const f = await fixture('Policy Grill');
    const res = await presign(f, { purpose: 'cover', contentType: 'image/png', size: 1000 });
    const { upload, media: row } = res.body;
    const file = await pngImage();
    const complete = () =>
      request(app)
        .post(`${f.base}/uploads/${row.id}/complete`)
        .set('Authorization', f.staff.manager);
    const key = await originalKeyOf(row.id);

    expect((await uploadTo(upload, file, { 'Content-Type': 'text/html' })).status).toBe(403);
    const elsewhere = { ...upload, url: upload.url.replace(row.id, uuidv7()) };
    expect((await uploadTo(elsewhere, file)).status).toBe(403);
    expect(await storage.head(key)).toBeNull();

    const big = Buffer.alloc(10 * 1024 * 1024 + 1);
    expect((await uploadTo(upload, big)).status).toBe(200);
    const refused = await complete();
    expect([refused.status, refused.body.code]).toEqual([400, 'FILE_TOO_LARGE']);
    expect(await storage.head(key)).toBeNull();

    // Swapped for a large file after "complete": the worker does not read it either.
    expect((await uploadTo(upload, file)).status).toBe(200);
    expect((await complete()).status).toBe(202);
    await uploadTo(upload, big);
    expect(await processMedia({ db: infra.deps.db, storage }, row.id)).toBe('failed');
    const [failed] = await infra.deps.db.select().from(media).where(eq(media.id, row.id));
    expect(failed!.failureReason).toBe('FILE_TOO_LARGE');
  });
});

describe('a folder for every restaurant', () => {
  it('keeps two restaurants apart and survives a new name', async () => {
    const [a, b] = [await fixture('Mappe A'), await fixture('Mappe B')];
    const slot = { contentType: 'image/png', size: 1000 };
    const keyFor = async (f: Fixture, purpose: string) =>
      originalKeyOf((await presign(f, { ...slot, purpose })).body.media.id);
    // Two first uploads at once get the same folder.
    const keys = await Promise.all([keyFor(a, 'logo'), keyFor(a, 'cover')]);
    keys.push(await keyFor(a, 'menu_item'), await keyFor(a, 'combo'));
    expect(keys.map((k) => k.split('/').slice(0, 4).join('/'))).toEqual(
      ['logo', 'cover', 'menu', 'combos'].map((x) => `originals/restaurants/${folderOf(a)}/${x}`),
    );
    expect(await keyFor(b, 'logo')).toContain(`originals/restaurants/${folderOf(b)}/logo/`);

    // A renamed restaurant keeps its folder, and another one that takes over the old name gets its own.
    const { db } = infra.deps;
    const old = a.restaurant.slug;
    await db
      .update(restaurants)
      .set({ slug: `${old}-ny` })
      .where(eq(restaurants.id, a.restaurant.id));
    expect(await keyFor(a, 'logo')).toContain(`/${folderOf(a)}/`);
    const c = await fixture('Mappe C');
    await db.update(restaurants).set({ slug: old }).where(eq(restaurants.id, c.restaurant.id));
    c.restaurant.slug = old;
    expect(folderOf(c)).not.toBe(folderOf(a));
    expect(await keyFor(c, 'logo')).toContain(`/${folderOf(c)}/`);
  });

  it('images stored before there were folders keep working', async () => {
    const f = await fixture('Gammel Mappe');
    const { db } = infra.deps;
    const id = uuidv7();
    const key = `originals/${f.restaurant.id}/${id}`;
    await storage.put(key, await pngImage(), 'image/png');
    await db.insert(media).values({
      id,
      restaurantId: f.restaurant.id,
      purpose: 'logo',
      originalKey: key,
      contentType: 'image/png',
      declaredBytes: 1000,
      status: 'processing',
    });
    expect(await processMedia({ db, storage }, id)).toBe('ready');
    const [row] = await db.select().from(media).where(eq(media.id, id));
    expect((await fetch(storage.publicUrl(row!.variants!.card!.webp.key))).status).toBe(200);
  });

  it('with one bucket (MinIO, AWS S3) only public/ can be opened', async () => {
    const one = new S3ObjectStorage({
      ...s3,
      bucket: 'one-bucket',
      publicBucket: undefined,
      publicBaseUrl: s3.publicBaseUrl.replace(PUBLIC_BUCKET, 'one-bucket'),
    });
    await setupBucket(one, ['http://localhost:3000']);
    const status = async (key: string) => {
      await one.put(key, Buffer.from('x'), 'text/plain');
      return (await fetch(one.publicUrl(key))).status;
    };
    expect(await status('public/a/b.txt')).toBe(200);
    expect(await status('originals/a/b')).toBe(403);
    expect(await status('private/a/b.txt')).toBe(403);
  });
});

describe('complete, process, read', () => {
  it('processes an upload into public variants; originals stay private', async () => {
    const f = await fixture('Process Thai');
    const file = await pngImage(1600, 1000);
    const res = await presign(f, {
      purpose: 'menu_item',
      contentType: 'image/png',
      size: file.length,
    });
    const id = res.body.media.id as string;
    const complete = () =>
      request(app).post(`${f.base}/uploads/${id}/complete`).set('Authorization', f.staff.manager);

    expect((await complete()).body.code).toBe('UPLOAD_MISSING');
    await uploadTo(res.body.upload, file);
    const started = await complete();
    expect(started.status).toBe(202);
    expect(started.body.status).toBe('processing');
    expect((await complete()).status).toBe(202); // idempotent
    const events = await infra.deps.db
      .select()
      .from(outbox)
      .where(and(eq(outbox.aggregateId, id), eq(outbox.eventType, 'media.uploaded')));
    expect(events).toHaveLength(1);

    expect(await processMedia({ db: infra.deps.db, storage }, id)).toBe('ready');
    expect(await processMedia({ db: infra.deps.db, storage }, id)).toBe('skipped');

    const get = await request(app)
      .get(`${f.base}/uploads/${id}`)
      .set('Authorization', f.staff.kitchen);
    expect(get.body).toMatchObject({ status: 'ready', width: 1600, height: 1000, attached: false });
    expect(get.body.variants.card).toMatchObject({ width: 480, height: 300 });
    expect(get.body.variants.card.webp).toBe(imageUrl(f, 'menu', id, 'card.webp'));
    expect(get.body.variants.full.jpeg).toBe(imageUrl(f, 'menu', id, 'full.jpg'));

    const card = await fetch(get.body.variants.card.webp);
    expect(card.status).toBe(200);
    expect(card.headers.get('content-type')).toBe('image/webp');
    expect(card.headers.get('cache-control')).toContain('immutable');
    const original = await originalKeyOf(id);
    expect(await storage.head(original)).not.toBeNull();
    expect((await fetch(`${privateBase}/${original}`)).status).toBe(403);
    expect((await fetch(`${publicBase}/${original}`)).ok).toBe(false);

    // Another merchant cannot read it, even with the real id.
    const other = await fixture('Other Thai');
    expect(
      (await request(app).get(`${other.base}/uploads/${id}`).set('Authorization', other.owner))
        .status,
    ).toBe(404);
    expect(
      (
        await request(app)
          .post(`${other.base}/uploads/${id}/complete`)
          .set('Authorization', other.owner)
      ).status,
    ).toBe(404);
  });

  it('a file that is not an image fails with a reason', async () => {
    const f = await fixture('Fake Png');
    const fake = Buffer.from('<html><script>alert(1)</script></html>'.repeat(10));
    const res = await presign(f, { purpose: 'logo', contentType: 'image/png', size: fake.length });
    await uploadTo(res.body.upload, fake);
    await request(app)
      .post(`${f.base}/uploads/${res.body.media.id}/complete`)
      .set('Authorization', f.owner);
    expect(await processMedia({ db: infra.deps.db, storage }, res.body.media.id)).toBe('failed');
    const get = await request(app)
      .get(`${f.base}/uploads/${res.body.media.id}`)
      .set('Authorization', f.owner);
    expect(get.body).toMatchObject({
      status: 'failed',
      failureReason: 'UNSUPPORTED_FORMAT',
      variants: null,
    });
  });
});

describe('logo and cover', () => {
  it('attaches ready images, shows them on the profile and satisfies the logo check', async () => {
    const f = await fixture('Logo Burger');
    const check = async () =>
      (await request(app).get(`${f.base}/go-live-check`).set('Authorization', f.owner)).body
        .blockers;
    expect(await check()).toContain('NO_LOGO');

    const logo = await readyImage(f, 'logo');
    const cover = await readyImage(f, 'cover');
    const patch = (body: object) =>
      request(app).patch(f.base).set('Authorization', f.owner).send(body);

    expect((await patch({ logoMediaId: cover })).body.code).toBe('MEDIA_WRONG_PURPOSE');
    expect((await patch({ logoMediaId: uuidv7() })).body.code).toBe('MEDIA_NOT_FOUND');
    const pending = await presign(f, { purpose: 'logo', contentType: 'image/png', size: 10 });
    expect((await patch({ logoMediaId: pending.body.media.id })).body.code).toBe('MEDIA_NOT_READY');

    const ok = await patch({ logoMediaId: logo, coverMediaId: cover });
    expect(ok.status).toBe(200);
    expect(ok.body.logo.thumb.webp).toBe(imageUrl(f, 'logo', logo, 'thumb.webp'));
    expect(ok.body.cover.full.jpeg).toBe(imageUrl(f, 'cover', cover, 'full.jpg'));
    expect(await check()).not.toContain('NO_LOGO');

    // Another restaurant cannot use it.
    const other = await fixture('Thief Burger');
    expect(
      (
        await request(app)
          .patch(other.base)
          .set('Authorization', other.owner)
          .send({ logoMediaId: logo })
      ).body.code,
    ).toBe('MEDIA_NOT_FOUND');

    // Replacing detaches the old logo.
    const logo2 = await readyImage(f, 'logo');
    expect((await patch({ logoMediaId: logo2 })).body.logo.card.webp).toContain(logo2);
    const [old] = await infra.deps.db.select().from(media).where(eq(media.id, logo));
    expect(old!.attachedToId).toBeNull();

    // Removing the cover is fine; the logo cannot be removed once live.
    expect((await patch({ coverMediaId: null })).body.cover).toBeNull();
    await infra.deps.db
      .update(restaurants)
      .set({
        status: 'live',
        addressStreet: 'Algade 1',
        addressPostcode: '8000',
        addressCity: 'Aarhus C',
        location: { lat: 56.15, lng: 10.2 },
      })
      .where(eq(restaurants.id, f.restaurant.id));
    expect((await patch({ logoMediaId: null })).body.code).toBe('LOGO_REQUIRED');
    const pub = await request(app).get(`/api/v1/restaurants/${ok.body.slug}`);
    expect(pub.body.logo.card.avif).toBe(imageUrl(f, 'logo', logo2, 'card.avif'));
  });
});

// ---------- the platform's own images ----------

async function admin(role: AdminRole) {
  const user = await createUser(`admin-${role}`);
  await infra.deps.db.insert(adminUsers).values({ userId: user.id, role, totpSecretEnc: 'test' });
  const auth = `Bearer ${await tokens.signAccess({
    userId: user.id,
    sessionId: uuidv7(),
    mfa: true,
    adminRole: role,
  })}`;
  return (method: 'get' | 'post' | 'put' | 'patch' | 'delete', path: string, body?: object) => {
    const r = request(app)[method](`/api/v1/admin${path}`).set('Authorization', auth);
    return body ? r.send(body) : r;
  };
}
type AdminCall = Awaited<ReturnType<typeof admin>>;

/** Presign → upload → complete → process, as a super admin. */
async function platformImage(call: AdminCall, purpose: string, file?: Buffer) {
  const body = file ?? (await pngImage());
  const res = await call('post', '/uploads/presign', {
    purpose,
    contentType: 'image/png',
    size: body.length,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const folder = { banner: 'banners', cuisine: 'cuisines', platform: 'app' }[purpose];
  expect(await originalKeyOf(res.body.media.id)).toBe(
    `originals/platform/${folder}/${res.body.media.id}`,
  );
  expect((await uploadTo(res.body.upload, body)).status).toBe(200);
  const id = res.body.media.id as string;
  expect((await call('post', `/uploads/${id}/complete`)).status).toBe(202);
  await processMedia({ db: infra.deps.db, storage }, id);
  return id;
}

describe('platform images (super admin)', () => {
  const slot = { purpose: 'banner', contentType: 'image/png', size: 1000 };

  it('only super admins can upload or change them', async () => {
    const f = await fixture('No Platform');
    const customer = await bearer((await createUser('customer')).id);
    const routes = [
      ['post', '/uploads/presign', slot],
      ['get', `/uploads/${uuidv7()}`, undefined],
      ['post', `/uploads/${uuidv7()}/complete`, undefined],
      ['get', '/platform-images', undefined],
      ['put', '/platform-images/home_hero', { imageMediaId: null }],
      ['post', '/banners', { titleDa: 'x', imageUrl: 'https://a.dk/b.jpg', startsAt: new Date() }],
      ['patch', '/cuisines/pizza', { imageMediaId: null }],
    ] as const;
    for (const [method, path, body] of routes) {
      const url = `/api/v1/admin${path}`;
      const anonymous = await request(app)[method](url).send(body);
      expect(anonymous.status, path).toBe(401);
      for (const auth of [customer, f.owner, f.staff.manager]) {
        const res = await request(app)[method](url).set('Authorization', auth).send(body);
        expect(res.status, path).toBe(403);
      }
      for (const role of ['support', 'sales'] as const) {
        const call = await admin(role);
        expect((await call(method, path, body)).status, `${role} ${path}`).toBe(403);
      }
    }
    // A restaurant's uploads do not even exist for customers.
    expect((await presign(f, { ...slot, purpose: 'logo' }, customer)).status).toBe(404);
  });

  it('restaurant and platform images never mix', async () => {
    const f = await fixture('Separate Sushi');
    const superA = await admin('super');
    // Each side has its own purposes.
    for (const purpose of ['banner', 'cuisine', 'platform']) {
      expect((await presign(f, { ...slot, purpose }, f.owner)).body.code).toBe('VALIDATION_FAILED');
    }
    for (const purpose of ['logo', 'cover', 'menu_item', 'combo']) {
      expect((await superA('post', '/uploads/presign', { ...slot, purpose })).body.code).toBe(
        'VALIDATION_FAILED',
      );
    }
    const banner = await platformImage(superA, 'banner');
    const cover = await readyImage(f, 'cover');
    // Neither side can read or attach the other's image.
    expect(
      (await request(app).get(`${f.base}/uploads/${banner}`).set('Authorization', f.owner)).status,
    ).toBe(404);
    expect(
      (
        await request(app)
          .patch(f.base)
          .set('Authorization', f.owner)
          .send({ coverMediaId: banner })
      ).body.code,
    ).toBe('MEDIA_NOT_FOUND');
    expect((await superA('get', `/uploads/${cover}`)).status).toBe(404);
    expect(
      (await superA('put', '/platform-images/home_hero', { imageMediaId: cover })).body.code,
    ).toBe('MEDIA_NOT_FOUND');
    expect(
      (await superA('put', '/platform-images/home_hero', { imageMediaId: banner })).body.code,
    ).toBe('MEDIA_WRONG_PURPOSE');
    // The database refuses it too.
    await expect(
      infra.deps.db
        .update(media)
        .set({ restaurantId: f.restaurant.id })
        .where(eq(media.id, banner)),
    ).rejects.toThrow();
  });

  it('banners: upload, replace, external url, delete', async () => {
    const superA = await admin('super');
    const listed = async (id: string) =>
      (await request(app).get('/api/v1/banners')).body.items.find(
        (b: { id: string }) => b.id === id,
      );
    const startsAt = new Date(Date.now() - 1000).toISOString();
    expect((await superA('post', '/banners', { titleDa: 'Tom', startsAt })).status).toBe(400);

    const first = await platformImage(superA, 'banner', await pngImage(2400, 1200));
    const both = { imageMediaId: first, imageUrl: 'https://a.dk/b.jpg' };
    expect((await superA('post', '/banners', { titleDa: 'To', startsAt, ...both })).status).toBe(
      400,
    );
    const made = await superA('post', '/banners', {
      titleDa: 'Uge 1',
      startsAt,
      imageMediaId: first,
    });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const id = made.body.id as string;
    const shown = await listed(id);
    expect(shown.imageUrl).toBe(`${publicBase}/public/platform/banners/${first}/full.webp`);
    expect(shown.image.full).toMatchObject({ width: 1920, height: 960 }); // larger than a dish photo
    expect((await fetch(shown.imageUrl)).status).toBe(200);
    // The same upload cannot serve two banners.
    expect(
      (await superA('post', '/banners', { titleDa: 'Kopi', startsAt, imageMediaId: first })).body
        .code,
    ).toBe('MEDIA_IN_USE');

    // Changing only the title keeps the image.
    await superA('patch', `/banners/${id}`, { titleDa: 'Uge 2' });
    expect((await listed(id)).imageUrl).toContain(first);

    const second = await platformImage(superA, 'banner');
    await superA('patch', `/banners/${id}`, { imageMediaId: second });
    expect((await listed(id)).imageUrl).toContain(second);
    const attached = async (mediaId: string) =>
      (await infra.deps.db.select().from(media).where(eq(media.id, mediaId)))[0]!.attachedToId;
    expect(await attached(first)).toBeNull();

    await superA('patch', `/banners/${id}`, { imageUrl: 'https://a.dk/b.jpg' });
    expect(await listed(id)).toMatchObject({ image: null, imageUrl: 'https://a.dk/b.jpg' });
    expect(await attached(second)).toBeNull();

    const third = await platformImage(superA, 'banner');
    await superA('patch', `/banners/${id}`, { imageMediaId: third });
    expect((await superA('delete', `/banners/${id}`)).status).toBe(204);
    expect(await listed(id)).toBeUndefined();
    expect(await attached(third)).toBeNull();
  });

  it('cuisines carry the chosen image', async () => {
    const superA = await admin('super');
    const cuisine = async () =>
      (await request(app).get('/api/v1/cuisines')).body.items.find(
        (c: { code: string }) => c.code === 'image-test',
      );
    const image = await platformImage(superA, 'cuisine');
    const made = await superA('post', '/cuisines', {
      code: 'image-test',
      nameDa: 'Billede',
      nameEn: 'Image',
      imageMediaId: image,
    });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(made.body.image.card.webp).toContain(image);
    expect(made.body.id).toBeUndefined();
    expect(await cuisine()).toEqual({
      code: 'image-test',
      nameDa: 'Billede',
      nameEn: 'Image',
      image: expect.objectContaining({ thumb: expect.anything() }),
    });
    await superA('patch', '/cuisines/image-test', { nameEn: 'Picture' });
    expect((await cuisine()).image).not.toBeNull();
    const removed = await superA('patch', '/cuisines/image-test', { imageMediaId: null });
    expect(removed.body).toMatchObject({ nameEn: 'Picture', image: null });
    expect((await superA('delete', '/cuisines/image-test')).status).toBe(204);
  });

  it('fixed places in the apps: set, replace, back to the built-in look, audited', async () => {
    const superA = await admin('super');
    const hero = async () =>
      (await request(app).get('/api/v1/platform-images')).body.items.find(
        (i: { slot: string }) => i.slot === 'home_hero',
      );
    expect(await hero()).toEqual({ slot: 'home_hero', image: null });
    const one = await platformImage(superA, 'platform');
    const set = await superA('put', '/platform-images/home_hero', { imageMediaId: one });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    expect(set.body.items).toHaveLength(7);
    expect((await hero()).image.full.webp).toContain(one);
    expect((await superA('put', '/platform-images/nope', { imageMediaId: null })).status).toBe(400);

    // Housekeeping never deletes an image in use.
    await cleanupMedia(infra.deps.db, storage, new Date(Date.now() + 25 * 3600_000));
    expect((await fetch((await hero()).image.full.webp)).status).toBe(200);

    const two = await platformImage(superA, 'platform');
    await superA('put', '/platform-images/home_hero', { imageMediaId: two });
    expect((await hero()).image.full.webp).toContain(two);
    await superA('put', '/platform-images/home_hero', { imageMediaId: null });
    expect((await hero()).image).toBeNull();
    const log = await infra.deps.db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.action, 'admin.platform_image_changed'));
    expect(log.map((l) => l.after)).toEqual(
      expect.arrayContaining([
        { imageMediaId: one },
        { imageMediaId: two },
        { imageMediaId: null },
      ]),
    );
  });
});

describe('combo photo', () => {
  it('owner sets, keeps, replaces and removes it; customers see it on the menu', async () => {
    const f = await fixture('Combo Corner');
    const db = infra.deps.db;
    const [category] = await db
      .insert(menuCategories)
      .values({ restaurantId: f.restaurant.id, nameDa: 'Pizza' })
      .returning();
    const [item] = await db
      .insert(menuItems)
      .values({
        restaurantId: f.restaurant.id,
        categoryId: category!.id,
        nameDa: 'Margherita',
        basePriceOre: 8000,
        allergensDeclaredAt: new Date(),
      })
      .returning();
    await db
      .update(restaurants)
      .set({
        status: 'live',
        addressStreet: 'Algade 1',
        addressPostcode: '8000',
        addressCity: 'Aarhus C',
        location: { lat: 56.15, lng: 10.2 },
      })
      .where(eq(restaurants.id, f.restaurant.id));
    const call = (method: 'post' | 'patch' | 'get' | 'delete', path = '', body?: object) =>
      request(app)[method](`${f.base}/menu/combos${path}`).set('Authorization', f.owner).send(body);
    const onMenu = async () =>
      (await request(app).get(`/api/v1/restaurants/${f.restaurant.slug}/menu`)).body.combos?.[0];

    const photo = await readyImage(f, 'combo');
    const made = await call('post', '', {
      nameDa: 'Menu',
      priceOre: 9900,
      slots: [{ nameDa: 'Pizza', choices: [{ itemId: item!.id }] }],
      imageMediaId: photo,
    });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(made.body.image.card.webp).toContain(photo);
    expect((await onMenu()).image.card.webp).toContain(photo);

    const { id } = made.body as { id: string };
    const kept = await call('patch', `/${id}`, { version: made.body.version, priceOre: 9500 });
    expect(kept.body.image.card.webp).toContain(photo);
    const dish = await readyImage(f, 'menu_item');
    expect(
      (await call('patch', `/${id}`, { version: kept.body.version, imageMediaId: dish })).body.code,
    ).toBe('MEDIA_WRONG_PURPOSE');
    const removed = await call('patch', `/${id}`, {
      version: kept.body.version,
      imageMediaId: null,
    });
    expect(removed.body.image).toBeNull();
    expect((await onMenu()).image).toBeNull();

    const again = await call('patch', `/${id}`, {
      version: removed.body.version,
      imageMediaId: photo,
    });
    expect(again.body.image.card.webp).toContain(photo);
    expect((await call('delete', `/${id}`)).status).toBe(204);
    const [row] = await db.select().from(media).where(eq(media.id, photo));
    expect(row!.attachedToId).toBeNull();
  });
});

describe('cleanup', () => {
  it('deletes unattached uploads after 24 h and originals after 7 days', async () => {
    const f = await fixture('Cleanup Cafe');
    const kept = await readyImage(f, 'logo');
    await request(app).patch(f.base).set('Authorization', f.owner).send({ logoMediaId: kept });
    const orphan = await readyImage(f, 'menu_item');
    const [orphanRow] = await infra.deps.db.select().from(media).where(eq(media.id, orphan));
    const [keptRow] = await infra.deps.db.select().from(media).where(eq(media.id, kept));

    // Nothing is old enough yet.
    expect(await cleanupMedia(infra.deps.db, storage)).toEqual({ orphans: 0, originals: 0 });

    const in25h = new Date(Date.now() + 25 * 3600_000);
    const first = await cleanupMedia(infra.deps.db, storage, in25h);
    expect(first.orphans).toBeGreaterThanOrEqual(1);
    expect(await infra.deps.db.select().from(media).where(eq(media.id, orphan))).toHaveLength(0);
    expect(await storage.head(orphanRow!.originalKey)).toBeNull();
    expect(await storage.head(orphanRow!.variants!.card!.webp.key)).toBeNull();
    expect(await storage.head(keptRow!.originalKey)).not.toBeNull();

    const in8d = new Date(Date.now() + 8 * 24 * 3600_000);
    const second = await cleanupMedia(infra.deps.db, storage, in8d);
    expect(second.originals).toBeGreaterThanOrEqual(1);
    const [after] = await infra.deps.db.select().from(media).where(eq(media.id, kept));
    expect(after!.originalDeletedAt).not.toBeNull();
    expect(await storage.head(keptRow!.originalKey)).toBeNull();
    expect(await storage.head(keptRow!.variants!.card!.webp.key)).not.toBeNull();
  });
});

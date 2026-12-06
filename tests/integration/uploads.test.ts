import { randomInt } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import type { Express } from 'express';
import request from 'supertest';
import sharp from 'sharp';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setupBucket } from '../../src/integrations/storage/bucket-setup.js';
import { S3ObjectStorage } from '../../src/integrations/storage/object-storage.js';
import { media } from '../../src/models/media.js';
import { merchants, restaurants, type StaffRole } from '../../src/models/merchants.js';
import { posDevices } from '../../src/models/onboarding.js';
import { outbox } from '../../src/models/platform.js';
import { users } from '../../src/models/users.js';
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
const BUCKET = 'test-media';

let infra: TestInfra;
let minio: StartedTestContainer;
let storage: S3ObjectStorage;
let publicBase: string;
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
  publicBase = `${endpoint}/${BUCKET}`;
  storage = new S3ObjectStorage({
    bucket: BUCKET,
    region: 'eu-north-1',
    endpoint,
    forcePathStyle: true,
    accessKeyId: 'testkey',
    secretAccessKey: 'testsecret123',
    publicBaseUrl: publicBase,
  });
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

/** Sends the file the way a browser would: multipart POST with the policy fields first. */
async function uploadTo(
  upload: { url: string; fields: Record<string, string> },
  file: Buffer,
  overrides: Record<string, string> = {},
) {
  const form = new FormData();
  for (const [k, v] of Object.entries({ ...upload.fields, ...overrides })) form.append(k, v);
  form.append('file', new Blob([new Uint8Array(file)]), 'photo.png');
  return fetch(upload.url, { method: 'POST', body: form });
}

async function presign(f: Fixture, body: object, auth = f.staff.manager) {
  return request(app).post(`${f.base}/uploads/presign`).set('Authorization', auth).send(body);
}

/** Presign → upload → complete → process. Returns the media id. */
async function readyImage(f: Fixture, purpose: string, file?: Buffer) {
  const body = file ?? (await pngImage());
  const res = await presign(f, { purpose, contentType: 'image/png', size: body.length });
  expect(res.status).toBe(201);
  expect((await uploadTo(res.body.upload, body)).status).toBe(204);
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
    expect(res.body.upload.url).toContain(BUCKET);
    expect(res.body.upload.fields.key).toBe(`originals/${f.restaurant.id}/${res.body.media.id}`);
    expect(res.body.upload.fields['Content-Type']).toBe('image/jpeg');
    expect(res.body.upload.fields.Policy).toBeTruthy();
  });

  it('the storage policy enforces the size limit and the content type', async () => {
    const f = await fixture('Policy Grill');
    const res = await presign(f, { purpose: 'cover', contentType: 'image/png', size: 1000 });
    const big = await uploadTo(res.body.upload, Buffer.alloc(10 * 1024 * 1024 + 1));
    expect(big.status).toBe(400);
    expect(await big.text()).toContain('EntityTooLarge');
    const wrongType = await uploadTo(res.body.upload, await pngImage(), {
      'Content-Type': 'text/html',
    });
    expect(wrongType.status).toBe(403);
    expect(await storage.head(res.body.upload.fields.key)).toBeNull();
    expect((await uploadTo(res.body.upload, await pngImage())).status).toBe(204);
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
    expect(get.body.variants.card.webp).toBe(`${publicBase}/public/media/${id}/card.webp`);
    expect(get.body.variants.full.jpeg).toBe(`${publicBase}/public/media/${id}/full.jpg`);

    const card = await fetch(get.body.variants.card.webp);
    expect(card.status).toBe(200);
    expect(card.headers.get('content-type')).toBe('image/webp');
    expect(card.headers.get('cache-control')).toContain('immutable');
    const original = await fetch(`${publicBase}/originals/${f.restaurant.id}/${id}`);
    expect(original.status).toBe(403);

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
    expect(ok.body.logo.thumb.webp).toBe(`${publicBase}/public/media/${logo}/thumb.webp`);
    expect(ok.body.cover.full.jpeg).toBe(`${publicBase}/public/media/${cover}/full.jpg`);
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
    expect(pub.body.logo.card.avif).toBe(`${publicBase}/public/media/${logo2}/card.avif`);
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

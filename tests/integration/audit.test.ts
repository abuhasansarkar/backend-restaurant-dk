import { randomInt } from 'node:crypto';
import { hash } from '@node-rs/argon2';
import { and, eq, sql } from 'drizzle-orm';
import type { Express } from 'express';
import request, { type Response } from 'supertest';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { auditLogs } from '../../src/models/audit.js';
import { emailTokens } from '../../src/models/auth.js';
import { merchants, restaurants } from '../../src/models/merchants.js';
import { adminUsers, users, type AdminRole } from '../../src/models/users.js';
import { createAccessService, type AccessService } from '../../src/services/access.service.js';
import {
  maintainAuditPartitions,
  recordAudit,
  type AuditContext,
} from '../../src/services/audit.service.js';
import {
  createMembershipService,
  type MembershipService,
} from '../../src/services/membership.service.js';
import { createTokenService } from '../../src/services/token.service.js';
import { encrypt, sha256 } from '../../src/utils/crypto.js';
import { generateTotpSecret, timeStep, totpCode } from '../../src/utils/totp.js';
import {
  startTestInfra,
  TEST_ENCRYPTION_KEY,
  testConfig,
  type TestInfra,
} from '../helpers/test-app.js';

let infra: TestInfra;
let app: Express;
let access: AccessService;
let memberships: MembershipService;
const tokens = createTokenService(testConfig().auth.accessTokenSecret);
const PASSWORD = 'correct horse battery staple';

beforeAll(async () => {
  infra = await startTestInfra();
  app = infra.makeApp();
  access = createAccessService({ db: infra.deps.db, redis: infra.deps.redis });
  memberships = createMembershipService({ db: infra.deps.db, access });
});

afterAll(async () => {
  await infra?.stop();
});

// ---------- helpers ----------

let seq = 0;

async function createUser(label: string, withPassword = false) {
  const [user] = await infra.deps.db
    .insert(users)
    .values({
      email: `${label}-${Date.now()}-${seq++}@example.dk`,
      firstName: label,
      lastName: 'Test',
      emailVerifiedAt: new Date(),
      ...(withPassword ? { passwordHash: await hash(PASSWORD) } : {}),
    })
    .returning();
  return user!;
}

async function bearer(userId: string, admin?: AdminRole) {
  return `Bearer ${await tokens.signAccess({
    userId,
    sessionId: uuidv7(),
    mfa: Boolean(admin),
    ...(admin ? { adminRole: admin } : {}),
  })}`;
}

async function createMerchant(name: string) {
  const [merchant] = await infra.deps.db
    .insert(merchants)
    .values({ legalName: `${name} ApS`, cvr: String(randomInt(10_000_000, 99_999_999)) })
    .returning();
  const [r1, r2] = await infra.deps.db
    .insert(restaurants)
    .values([
      { merchantId: merchant!.id, name: `${name} One`, slug: `${name}-one-${seq++}` },
      { merchantId: merchant!.id, name: `${name} Two`, slug: `${name}-two-${seq++}` },
    ])
    .returning();
  const owner = await createUser(`${name}-owner`, true);
  const ownerMembership = await memberships.addMember({
    merchantId: merchant!.id,
    userId: owner.id,
    isOwner: true,
  });
  const manager = await createUser(`${name}-manager`, true);
  const managerMembership = await memberships.addMember({
    merchantId: merchant!.id,
    userId: manager.id,
    roles: [{ restaurantId: r1!.id, role: 'manager' }],
  });
  return {
    merchant: merchant!,
    r1: r1!,
    r2: r2!,
    owner,
    ownerMembership,
    manager,
    managerMembership,
  };
}

const entriesFor = (entityId: string) =>
  infra.deps.db.select().from(auditLogs).where(eq(auditLogs.entityId, entityId));

const ctxOf = (userId: string, role: string): AuditContext => ({
  actorUserId: userId,
  actorRole: role,
  ip: '203.0.113.7',
  userAgent: 'test',
  requestId: 'req-1',
});

// ---------- tests ----------

describe('append-only storage', () => {
  it('refuses UPDATE, DELETE and TRUNCATE on the table and on partitions', async () => {
    await recordAudit(infra.deps.db, ctxOf(uuidv7(), 'system'), {
      action: 'test.entry',
      entity: 'test',
    });
    const month = new Date().toISOString().slice(0, 7).replace('-', '_');
    for (const statement of [
      `update audit_logs set action = 'tampered'`,
      `delete from audit_logs`,
      `truncate audit_logs`,
      `update audit_logs_${month} set action = 'tampered'`,
      `delete from audit_logs_${month}`,
      `truncate audit_logs_${month}`,
      `truncate audit_logs_default`,
    ]) {
      await expect(infra.deps.pool.query(statement), statement).rejects.toMatchObject({
        code: '42501',
      });
    }
  });

  it('commits or rolls back together with the business transaction', async () => {
    const entityId = uuidv7();
    await expect(
      infra.deps.db.transaction(async (tx) => {
        await recordAudit(tx, ctxOf(uuidv7(), 'system'), {
          action: 'test.rollback',
          entity: 'test',
          entityId,
        });
        throw new Error('business failure');
      }),
    ).rejects.toThrow('business failure');
    expect(await entriesFor(entityId)).toHaveLength(0);
  });

  it('stores only changed fields and redacts secrets', async () => {
    const entityId = uuidv7();
    await recordAudit(infra.deps.db, ctxOf(uuidv7(), 'owner'), {
      action: 'test.diff',
      entity: 'test',
      entityId,
      before: { name: 'Old', price: 100, passwordHash: 'x', same: 1 },
      after: { name: 'New', price: 100, passwordHash: 'y', same: 1 },
      metadata: { refreshToken: 'abc', importId: 'imp-1' },
    });
    const [entry] = await entriesFor(entityId);
    expect(entry!.before).toEqual({ name: 'Old' });
    expect(entry!.after).toEqual({ name: 'New' });
    expect(entry!.metadata).toEqual({ refreshToken: '[REDACTED]', importId: 'imp-1' });
  });

  it('maintains monthly partitions and drops those past retention', async () => {
    await infra.deps.pool.query(
      `create table audit_logs_2019_01 partition of audit_logs for values from ('2019-01-01 00:00Z') to ('2019-02-01 00:00Z')`,
    );
    // F30 C: the result now also reports the default partition's rows.
    const { dropped } = await maintainAuditPartitions(infra.deps.db, 6, '5 years');
    expect(dropped).toBe(1);
    const parts = await infra.deps.pool.query<{ relname: string }>(
      `select c.relname from pg_inherits i join pg_class c on c.oid = i.inhrelid join pg_class p on p.oid = i.inhparent where p.relname = 'audit_logs' order by 1`,
    );
    const names = parts.rows.map((r) => r.relname);
    expect(names).not.toContain('audit_logs_2019_01');
    expect(names).toContain('audit_logs_default');
    expect(names.filter((n) => /^audit_logs_\d{4}_\d{2}$/.test(n)).length).toBeGreaterThanOrEqual(
      7,
    );
  });

  it('F30: rows outside every partition move to their month; expired ones go', async () => {
    const { pool, db } = infra.deps;
    const insert = (id: string, at: string) =>
      pool.query(
        `insert into audit_logs (id, created_at, actor_role, action, entity) values ($1, $2, 'system', 'test.default', 'test')`,
        [id, at],
      );
    const future = uuidv7();
    const old = uuidv7();
    await insert(future, '2041-07-15T12:00:00Z'); // no partition that far ahead
    await insert(old, '2001-03-05T12:00:00Z'); // past the 5-year retention
    const inDefault = async () =>
      (await pool.query<{ n: number }>('select count(*)::int as n from audit_logs_default'))
        .rows[0]!.n;
    expect(await inDefault()).toBe(2);

    const r = await maintainAuditPartitions(db, 3, '5 years');
    expect(r).toMatchObject({ moved: 1, expired: 1, remaining: 0 });
    expect(await inDefault()).toBe(0);
    const moved = await pool.query<{ part: string }>(
      `select tableoid::regclass::text as part from audit_logs where id = $1`,
      [future],
    );
    expect(moved.rows[0]!.part).toBe('audit_logs_2041_07');
    expect((await pool.query('select 1 from audit_logs where id = $1', [old])).rowCount).toBe(0);
    // The new partition is append-only like the others.
    await expect(pool.query('truncate audit_logs_2041_07')).rejects.toThrow(/append-only/);
    await expect(pool.query(`delete from audit_logs where id = $1`, [future])).rejects.toThrow(
      /append-only/,
    );
    // Nothing to do the second time.
    expect(await maintainAuditPartitions(db, 3, '5 years')).toMatchObject({
      moved: 0,
      expired: 0,
      remaining: 0,
    });
  });
});

describe('audited auth actions', () => {
  it('staff logins are audited once with the merchant; customer logins are not', async () => {
    const f = await createMerchant('Alpha');
    const customer = await createUser('customer', true);

    for (const user of [f.manager, customer]) {
      const res: Response = await request(app)
        .post('/api/v1/auth/login')
        .set('User-Agent', 'audit-test')
        .send({ email: user.email, password: PASSWORD });
      expect(res.status).toBe(200);
    }

    const staff = await entriesFor(f.manager.id);
    expect(staff).toHaveLength(1);
    expect(staff[0]).toMatchObject({
      action: 'auth.login',
      actorRole: 'staff',
      merchantId: f.merchant.id,
      userAgent: 'audit-test',
    });
    expect(staff[0]!.requestId).toBeTruthy();
    expect(await entriesFor(customer.id)).toHaveLength(0);
  });

  it('records failed admin logins (password, TOTP, replay) and the successful one', async () => {
    const admin = await createUser('admin', true);
    const secret = generateTotpSecret();
    await infra.deps.db.insert(adminUsers).values({
      userId: admin.id,
      role: 'support',
      totpSecretEnc: encrypt(TEST_ENCRYPTION_KEY, secret),
    });

    await request(app)
      .post('/api/v1/auth/login')
      .send({ email: admin.email, password: 'nope nope nope' });
    const login = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: admin.email, password: PASSWORD });
    const challengeToken = login.body.challengeToken as string;
    const verify = (code: string) =>
      request(app).post('/api/v1/auth/admin/totp/verify').send({ challengeToken, code });

    expect((await verify(totpCode(secret, timeStep() - 5))).status).toBe(401);
    const code = totpCode(secret, timeStep());
    expect((await verify(code)).status).toBe(200);
    expect((await verify(code)).status).toBe(401);

    const entries = await entriesFor(admin.id);
    const summary = entries
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map((e) => [e.action, e.reason, e.actorRole]);
    expect(summary).toEqual([
      ['auth.login_failed', 'wrong_password', 'admin:support'],
      ['auth.login_failed', 'totp_invalid', 'admin:support'],
      ['auth.login', null, 'admin:support'],
      ['auth.login_failed', 'totp_replay', 'admin:support'],
    ]);
  });

  it('records logout-all and password reset', async () => {
    const user = await createUser('resetter', true);
    const out = await request(app)
      .post('/api/v1/auth/logout-all')
      .set('Authorization', await bearer(user.id));
    expect(out.status).toBe(204);

    const token = 'a-known-reset-token-for-the-audit-test';
    await infra.deps.db.insert(emailTokens).values({
      userId: user.id,
      purpose: 'reset_password',
      tokenHash: sha256(token),
      expiresAt: new Date(Date.now() + 3600_000),
    });
    const reset = await request(app)
      .post('/api/v1/auth/password/reset')
      .send({ token, password: 'an entirely new password' });
    expect(reset.status).toBe(204);

    const actions = (await entriesFor(user.id)).map((e) => e.action).sort();
    expect(actions).toEqual(['auth.logout_all', 'auth.password_reset']);
  });
});

describe('audited staff changes', () => {
  it('records each membership change exactly once with a diff', async () => {
    const f = await createMerchant('Bravo');
    const owner = (await access.get(f.owner.id))!;
    const ctx = ctxOf(f.owner.id, 'owner');

    await memberships.setRoles(
      owner,
      f.managerMembership,
      [
        { restaurantId: f.r1.id, role: 'manager' },
        { restaurantId: f.r2.id, role: 'cashier' },
      ],
      ctx,
    );
    await memberships.setOwner(owner, f.managerMembership, true, ctx);
    await memberships.removeMember(owner, f.managerMembership, ctx);

    const entries = (await entriesFor(f.managerMembership)).sort(
      (a, b) => a.createdAt.getTime() - b.createdAt.getTime(),
    );
    expect(entries.map((e) => e.action)).toEqual([
      'staff.added',
      'staff.roles_changed',
      'staff.owner_granted',
      'staff.removed',
    ]);
    expect(entries[0]!.actorRole).toBe('system');
    const rolesChanged = entries[1]!;
    expect(rolesChanged).toMatchObject({ actorUserId: f.owner.id, merchantId: f.merchant.id });
    expect(rolesChanged.before).toEqual({ roles: [{ restaurantId: f.r1.id, role: 'manager' }] });
    expect((rolesChanged.after as { roles: unknown[] }).roles).toHaveLength(2);
    expect(entries[2]!.before).toEqual({ isOwner: false });
    expect(entries[2]!.after).toEqual({ isOwner: true });
    expect(entries[3]!.after).toMatchObject({ status: 'removed', isOwner: false, roles: [] });
  });
});

describe('activity endpoints', () => {
  let a: Awaited<ReturnType<typeof createMerchant>>;
  let b: Awaited<ReturnType<typeof createMerchant>>;

  beforeAll(async () => {
    a = await createMerchant('Charlie');
    b = await createMerchant('Delta');
    const write = (ctx: AuditContext, restaurantId: string, merchantId: string, action: string) =>
      recordAudit(infra.deps.db, ctx, {
        action,
        entity: 'restaurant',
        entityId: restaurantId,
        merchantId,
        restaurantId,
        before: { name: 'Before' },
        after: { name: 'After' },
      });
    await write(ctxOf(a.manager.id, 'manager'), a.r1.id, a.merchant.id, 'restaurant.updated');
    await write(ctxOf(uuidv7(), 'admin:support'), a.r1.id, a.merchant.id, 'restaurant.paused');
    await write(ctxOf(a.owner.id, 'owner'), a.r2.id, a.merchant.id, 'restaurant.updated');
    await write(ctxOf(b.owner.id, 'owner'), b.r1.id, b.merchant.id, 'restaurant.updated');
  });

  it('shows a manager only their restaurant, without IPs and with anonymous platform staff', async () => {
    const res = await request(app)
      .get(`/api/v1/merchant/restaurants/${a.r1.id}/activity`)
      .set('Authorization', await bearer(a.manager.id));
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(2);
    expect(res.body.items.every((i: { restaurantId: string }) => i.restaurantId === a.r1.id)).toBe(
      true,
    );
    for (const item of res.body.items) {
      expect(item).not.toHaveProperty('ip');
      expect(item).not.toHaveProperty('userAgent');
      expect(item).not.toHaveProperty('requestId');
    }
    const adminItem = res.body.items.find(
      (i: { action: string }) => i.action === 'restaurant.paused',
    );
    expect(adminItem.actor).toEqual({
      userId: null,
      role: 'platform_support',
      name: 'Restaurant DK support',
    });
    const managerItem = res.body.items.find(
      (i: { action: string }) => i.action === 'restaurant.updated',
    );
    expect(managerItem.actor).toMatchObject({ userId: a.manager.id, name: 'Charlie-manager Test' });
    expect(managerItem.before).toEqual({ name: 'Before' });

    // Not assigned to restaurant 2, and never another merchant's restaurant.
    for (const id of [a.r2.id, b.r1.id]) {
      const other = await request(app)
        .get(`/api/v1/merchant/restaurants/${id}/activity`)
        .set('Authorization', await bearer(a.manager.id));
      expect(other.status).toBe(404);
    }
  });

  it('gives owners the whole merchant; managers cannot see it', async () => {
    const owner = await request(app)
      .get('/api/v1/merchant/activity')
      .set('Authorization', await bearer(a.owner.id));
    expect(owner.status).toBe(200);
    const merchantIds = new Set(
      (
        await infra.deps.db
          .select({ id: auditLogs.id })
          .from(auditLogs)
          .where(eq(auditLogs.merchantId, a.merchant.id))
      ).map((r) => r.id),
    );
    expect(owner.body.items.length).toBe(merchantIds.size);
    expect(owner.body.items.every((i: { id: string }) => merchantIds.has(i.id))).toBe(true);
    expect(owner.body.items.some((i: { action: string }) => i.action === 'staff.added')).toBe(true);

    const manager = await request(app)
      .get('/api/v1/merchant/activity')
      .set('Authorization', await bearer(a.manager.id));
    expect(manager.status).toBe(403);
  });

  it('validates the date range', async () => {
    const auth = await bearer(a.owner.id);
    const tooLong = await request(app)
      .get('/api/v1/merchant/activity')
      .query({ from: '2026-01-01T00:00:00Z', to: '2026-06-01T00:00:00Z' })
      .set('Authorization', auth);
    expect(tooLong.status).toBe(400);
    expect(tooLong.body.code).toBe('RANGE_TOO_LARGE');
    const reversed = await request(app)
      .get('/api/v1/merchant/activity')
      .query({ from: '2026-06-01T00:00:00Z', to: '2026-05-01T00:00:00Z' })
      .set('Authorization', auth);
    expect(reversed.body.code).toBe('INVALID_RANGE');
    const badCursor = await request(app)
      .get('/api/v1/merchant/activity')
      .query({ cursor: 'garbage' })
      .set('Authorization', auth);
    expect(badCursor.body.code).toBe('INVALID_CURSOR');
  });

  it('lets audit-reading admins search everything, with IPs and filters', async () => {
    const admin = await createUser('auditor');
    const res = await request(app)
      .get('/api/v1/admin/audit-logs')
      .query({ merchantId: b.merchant.id, entity: 'restaurant' })
      .set('Authorization', await bearer(admin.id, 'support'));
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0]).toMatchObject({ ip: '203.0.113.7', merchantId: b.merchant.id });

    const byActor = await request(app)
      .get('/api/v1/admin/audit-logs')
      .query({ actor: a.manager.id })
      .set('Authorization', await bearer(admin.id, 'super'));
    expect(
      byActor.body.items.every(
        (i: { actor: { userId: string } }) => i.actor.userId === a.manager.id,
      ),
    ).toBe(true);

    const sales = await request(app)
      .get('/api/v1/admin/audit-logs')
      .set('Authorization', await bearer(admin.id, 'sales'));
    expect(sales.status).toBe(403);
    const staff = await request(app)
      .get('/api/v1/admin/audit-logs')
      .set('Authorization', await bearer(a.owner.id));
    expect(staff.status).toBe(403);
  });

  it('paginates with a cursor without gaps or duplicates', async () => {
    const entityId = uuidv7();
    // One transaction: every row gets the same microsecond, which a Date cannot hold.
    await infra.deps.db.transaction(async (tx) => {
      for (let i = 0; i < 7; i++) {
        await recordAudit(tx, ctxOf(uuidv7(), 'system'), {
          action: `page.${i}`,
          entity: 'paging',
          entityId,
        });
      }
    });
    const auth = await bearer((await createUser('pager')).id, 'super');
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const res: Response = await request(app)
        .get('/api/v1/admin/audit-logs')
        .query({ entityId, limit: 3, ...(cursor ? { cursor } : {}) })
        .set('Authorization', auth);
      expect(res.status).toBe(200);
      seen.push(...res.body.items.map((i: { action: string }) => i.action));
      cursor = res.body.nextCursor;
    } while (cursor);
    expect(seen).toEqual(['page.6', 'page.5', 'page.4', 'page.3', 'page.2', 'page.1', 'page.0']);
  });
});

describe('integrity check', () => {
  it('every audit row has an action, entity and actor role', async () => {
    const [row] = await infra.deps.db
      .select({ count: sql<number>`count(*)::int` })
      .from(auditLogs)
      .where(
        and(
          sql`(${auditLogs.action} = '' or ${auditLogs.entity} = '' or ${auditLogs.actorRole} = '')`,
        ),
      );
    expect(row!.count).toBe(0);
  });
});

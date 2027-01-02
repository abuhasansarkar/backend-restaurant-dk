import { readFileSync } from 'node:fs';
import pg from 'pg';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '../../src/config/db.js';
import { isMigrated, runMigrations } from '../../src/db/migrate.js';
import { maintainAuditPartitions } from '../../src/services/audit.service.js';
import { startTestInfra, type TestInfra } from '../helpers/test-app.js';

/*
 * F30 C: scripts/db-roles.sql, applied to a migrated database (this file has its own container).
 * The runtime role may append to and read the audit log, never change or empty it.
 */

let infra: TestInfra;
const clients: pg.Client[] = [];
const pools: pg.Pool[] = [];

const ROLES_SQL = readFileSync(new URL('../../scripts/db-roles.sql', import.meta.url), 'utf8');

function urlFor(role: string, password: string) {
  const c = infra.pgContainer;
  return `postgres://${role}:${password}@${c.getHost()}:${c.getPort()}/${c.getDatabase()}`;
}

async function connect(role: string, password: string) {
  const client = new pg.Client({ connectionString: urlFor(role, password) });
  await client.connect();
  clients.push(client);
  return client;
}

beforeAll(async () => {
  infra = await startTestInfra();
  // Twice: the script must be safe to run again (after each migration).
  await infra.deps.pool.query(ROLES_SQL);
  await infra.deps.pool.query(ROLES_SQL);
  await infra.deps.pool.query(`alter role rdk_app login password 'app-test-pw'`);
  await infra.deps.pool.query(`alter role rdk_maintenance login password 'maint-test-pw'`);
});

afterAll(async () => {
  await Promise.all(clients.map((c) => c.end()));
  await Promise.all(pools.map((p) => p.end()));
  await infra?.stop();
});

const insertAudit = (client: pg.Client | pg.Pool, id: string, at = new Date().toISOString()) =>
  client.query(
    `insert into audit_logs (id, created_at, actor_role, action, entity) values ($1, $2, 'system', 'test.roles', 'test')`,
    [id, at],
  );

describe('database roles', () => {
  it('rdk_migrator owns every table and sequence, the migrations journal included', async () => {
    const { rows } = await infra.deps.pool.query(
      `select n.nspname, c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname in ('public', 'drizzle') and c.relkind in ('r', 'p', 'S')
         and pg_get_userbyid(c.relowner) <> 'rdk_migrator'
         and not exists (select 1 from pg_depend d where d.objid = c.oid and d.deptype = 'e')`,
    );
    expect(rows).toEqual([]);
  });

  it('rdk_migrator can run the migrations of the next release', async () => {
    await infra.deps.pool.query(`alter role rdk_migrator login password 'mig-test-pw'`);
    const pool = createPool(urlFor('rdk_migrator', 'mig-test-pw'));
    pools.push(pool);
    await expect(runMigrations(createDb(pool))).resolves.toBeUndefined();
  });

  it('rdk_app can tell whether the migrations have run, also without the right to the journal', async () => {
    const pool = createPool(urlFor('rdk_app', 'app-test-pw'), 2);
    pools.push(pool);
    await expect(isMigrated(pool)).resolves.toBe(true);
    await expect(pool.query('delete from drizzle.__drizzle_migrations')).rejects.toMatchObject({
      code: '42501',
    });
    await infra.deps.pool.query('revoke usage on schema drizzle from rdk_app');
    try {
      await expect(isMigrated(pool)).resolves.toBe(true);
    } finally {
      await infra.deps.pool.query('grant usage on schema drizzle to rdk_app');
    }
  });

  it('rdk_app appends to and reads the audit log; update, delete and truncate are refused', async () => {
    const app = await connect('rdk_app', 'app-test-pw');
    const id = uuidv7();
    await insertAudit(app, id);
    expect((await app.query('select 1 from audit_logs where id = $1', [id])).rowCount).toBe(1);

    for (const statement of [
      `update audit_logs set reason = 'x' where id = '${id}'`,
      `delete from audit_logs where id = '${id}'`,
      'truncate audit_logs',
      'truncate audit_logs_default',
      `delete from audit_logs_default`,
    ]) {
      await expect(app.query(statement), statement).rejects.toMatchObject({ code: '42501' });
    }
  });

  it('rdk_app works with business data but cannot change the schema or run audit maintenance', async () => {
    const app = await connect('rdk_app', 'app-test-pw');
    await app.query(
      `insert into app_settings (key, value, version) values ('roles.test', '1'::jsonb, 1)`,
    );
    await app.query(`update app_settings set version = 2 where key = 'roles.test'`);
    await app.query(`delete from app_settings where key = 'roles.test'`);
    // Identity columns work (outbox ids come from a sequence).
    await app.query(
      `insert into outbox (aggregate, aggregate_id, event_type, payload) values ('t', '1', 'roles.test', '{}')`,
    );
    // PostGIS functions stay callable.
    await app.query('select ST_MakePoint(10.2, 56.1)');

    await expect(app.query('create table roles_probe (id int)')).rejects.toMatchObject({
      code: '42501',
    });
    await expect(app.query('alter table outbox add column probe int')).rejects.toMatchObject({
      code: '42501',
    });
    await expect(
      app.query(`select audit_logs_drop_expired('1 day'::interval)`),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(app.query('select audit_logs_ensure_partitions(1)')).rejects.toMatchObject({
      code: '42501',
    });
  });

  it('rdk_maintenance runs the partition maintenance; new partitions stay append-only for rdk_app', async () => {
    const pool = createPool(urlFor('rdk_maintenance', 'maint-test-pw'), 2);
    pools.push(pool);
    const app = await connect('rdk_app', 'app-test-pw');
    const id = uuidv7();
    await insertAudit(app, id, '2042-03-10T10:00:00Z'); // lands in the default partition

    const result = await maintainAuditPartitions(createDb(pool), 2, '5 years');
    expect(result).toMatchObject({ moved: 1, remaining: 0 });

    const where = await app.query<{ part: string }>(
      'select tableoid::regclass::text as part from audit_logs where id = $1',
      [id],
    );
    expect(where.rows[0]!.part).toBe('audit_logs_2042_03');
    await expect(app.query(`delete from audit_logs_2042_03`)).rejects.toMatchObject({
      code: '42501',
    });
    await expect(app.query('truncate audit_logs_2042_03')).rejects.toMatchObject({
      code: '42501',
    });
    // The worker role still has the app's data rights.
    await pool.query(`select count(*) from outbox`);
  });
});

import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it } from 'vitest';
import { createDb, createPool } from '../../src/config/db.js';
import { POSTGIS_IMAGE } from '../helpers/test-app.js';

/*
 * A lost database connection (restart, failover, network) must never end the process: node-postgres
 * emits 'error' on the client or pool, and an 'error' event without a listener is an uncaught
 * exception, which Vitest reports as a failed run.
 */
let container: StartedPostgreSqlContainer;
let admin: pg.Client;
let pool: pg.Pool;

beforeAll(async () => {
  container = await new PostgreSqlContainer(POSTGIS_IMAGE).start();
  admin = new pg.Client({ connectionString: container.getConnectionUri() });
  await admin.connect();
});

afterAll(async () => {
  await admin?.end();
  await container?.stop();
});

beforeEach(() => {
  // One connection: a client that is not given back would block the next query.
  pool = createPool(container.getConnectionUri(), 1);
});

afterEach(async () => {
  await pool.end();
});

async function terminate(pid: number) {
  await admin.query('select pg_terminate_backend($1)', [pid]);
  // The server closes the socket asynchronously; let the client see it.
  await new Promise((resolve) => setTimeout(resolve, 300));
}

describe('lost database connections', () => {
  it('recovers when an idle connection is closed by the server', async () => {
    const { rows } = await pool.query<{ pid: number }>('select pg_backend_pid() as pid');
    await terminate(rows[0]!.pid);

    const next = await pool.query<{ ok: number }>('select 1 as ok');
    expect(next.rows[0]?.ok).toBe(1);
  });

  it('fails only the transaction when its connection is closed between queries', async () => {
    const db = createDb(pool);
    await expect(
      db.transaction(async (tx) => {
        const { rows } = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
        await terminate(rows[0]!.pid);
        await tx.execute(sql`select 1`);
      }),
    ).rejects.toThrow();

    const next = await pool.query<{ ok: number }>('select 1 as ok');
    expect(next.rows[0]?.ok).toBe(1);
  });
});

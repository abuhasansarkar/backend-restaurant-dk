import { is } from 'drizzle-orm';
import { getTableConfig, PgTable } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { CONTACT_VISIBLE_HOURS, PII_NAME_PATTERN, PII_REGISTRY } from '../../src/config/privacy.js';
import {
  NOTIFICATION_EVENT_TYPES,
  routeEvent,
} from '../../src/jobs/handlers/notification-events.handler.js';
import * as models from '../../src/models/index.js';
import {
  exportParams,
  reauthBody,
  saveConsentsBody,
} from '../../src/validators/privacy.validators.js';
import { contactVisible } from '../../src/views/order.view.js';

const tables = (Object.values(models) as unknown[])
  .filter((v): v is PgTable => is(v, PgTable))
  .map((t) => getTableConfig(t));

describe('PII registry (F22 acceptance)', () => {
  it('covers every table in the schema, and nothing else', () => {
    const names = tables.map((t) => t.name).sort();
    expect(names.filter((n) => !PII_REGISTRY[n])).toEqual([]);
    expect(Object.keys(PII_REGISTRY).filter((n) => !names.includes(n))).toEqual([]);
  });

  it('classifies every column that looks personal', () => {
    const unclassified: string[] = [];
    for (const t of tables) {
      const entry = PII_REGISTRY[t.name]!;
      for (const c of t.columns) {
        if (!PII_NAME_PATTERN.test(c.name)) continue;
        if (entry.personal[c.name] || entry.notPersonal?.includes(c.name)) continue;
        unclassified.push(`${t.name}.${c.name}`);
      }
    }
    expect(unclassified).toEqual([]);
  });

  it('lists only real columns, never as both personal and not', () => {
    for (const t of tables) {
      const entry = PII_REGISTRY[t.name]!;
      const columns = t.columns.map((c) => c.name);
      for (const name of [...Object.keys(entry.personal), ...(entry.notPersonal ?? [])]) {
        expect(columns, `${t.name}.${name}`).toContain(name);
      }
      for (const name of entry.notPersonal ?? []) {
        expect(entry.personal[name], `${t.name}.${name}`).toBeUndefined();
      }
    }
  });

  it('every personal column has a retention rule, and a reason when kept after deletion', () => {
    for (const [table, entry] of Object.entries(PII_REGISTRY)) {
      for (const [column, rule] of Object.entries(entry.personal)) {
        expect(rule.retention, `${table}.${column}`).toBeTruthy();
        if (rule.onAccountDeletion === 'keep') expect(rule.why, `${table}.${column}`).toBeTruthy();
      }
    }
  });
});

describe('contact masking (D15)', () => {
  const now = new Date('2026-12-07T12:00:00Z');
  const hoursAgo = (h: number) => new Date(now.getTime() - h * 3.6e6);
  it('shows contact data while open and until 24 h after the end', () => {
    expect(contactVisible({ closedAt: null }, now)).toBe(true);
    expect(contactVisible({ closedAt: hoursAgo(CONTACT_VISIBLE_HOURS - 0.1) }, now)).toBe(true);
    expect(contactVisible({ closedAt: hoursAgo(CONTACT_VISIBLE_HOURS + 0.1) }, now)).toBe(false);
  });
});

describe('privacy validators and routing', () => {
  it('re-authentication takes exactly one of password and otp', () => {
    expect(reauthBody.safeParse({ password: 'x' }).success).toBe(true);
    expect(reauthBody.safeParse({ otp: '123456' }).success).toBe(true);
    expect(reauthBody.safeParse({}).success).toBe(false);
    expect(reauthBody.safeParse({ password: 'x', otp: '123456' }).success).toBe(false);
    expect(reauthBody.safeParse({ otp: '12345' }).success).toBe(false);
    expect(reauthBody.safeParse({ password: 'x', extra: 1 }).success).toBe(false);
  });

  it('consents need a version and at least one choice', () => {
    expect(saveConsentsBody.safeParse({ analytics: true, version: '2026-12' }).success).toBe(true);
    expect(saveConsentsBody.safeParse({ version: '2026-12' }).success).toBe(false);
    expect(saveConsentsBody.safeParse({ analytics: true }).success).toBe(false);
    expect(saveConsentsBody.safeParse({ analytics: true, version: 'a b' }).success).toBe(false);
    expect(exportParams.safeParse({ id: 'nope' }).success).toBe(false);
  });

  it('a ready export is told to the account by email and in-app', () => {
    expect(NOTIFICATION_EVENT_TYPES.has('account.export_ready')).toBe(true);
    expect(routeEvent('account.export_ready', {})).toEqual([
      { templateKey: 'account.export_ready', audience: 'account', channels: ['email', 'in_app'] },
    ]);
  });
});

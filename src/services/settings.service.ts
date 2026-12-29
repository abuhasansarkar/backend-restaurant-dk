import { eq, inArray } from 'drizzle-orm';
import type { Db } from '../config/db.js';
import {
  APP_BUILD_SETTINGS,
  SETTING_KEYS,
  SETTINGS,
  SETTINGS_CACHE_MS,
  type SettingKey,
  type Settings,
} from '../config/settings.js';
import { appSettings } from '../models/platform.js';
import type { DbOrTx } from '../repositories/users.repository.js';
import { AppError } from '../utils/errors.js';
import { recordAudit, type AuditContext } from './audit.service.js';

export const SettingsErrors = {
  versionConflict: (key: string, version: number) =>
    new AppError(
      'SETTINGS_VERSION_CONFLICT',
      409,
      'Someone else changed this setting; reload and try again',
      { key, version },
    ),
  invalid: (key: string, message: string) =>
    new AppError('VALIDATION_FAILED', 400, message, {
      errors: [{ path: ['value'], message }],
      key,
    }),
};

/** A stored value if it is a whole number within the bounds, else the code default. */
export function settingValue(key: SettingKey, raw: unknown): number {
  const spec = SETTINGS[key];
  const n = Number(raw);
  return raw !== null && raw !== undefined && Number.isInteger(n) && n >= spec.min && n <= spec.max
    ? n
    : spec.default;
}

/** Rules between keys (checked on save). */
export function crossCheck(values: Settings): string | null {
  if (values['orders.auto_expire_minutes'] <= values['orders.ack_escalation_minutes']) {
    return 'The expiry must be longer than the escalation';
  }
  for (const { min, latest } of Object.values(APP_BUILD_SETTINGS)) {
    if (values[latest] > 0 && values[min] > values[latest]) {
      return 'The oldest allowed build cannot be newer than the newest one';
    }
  }
  return null;
}

let cache: { at: number; values: Settings } | null = null;

/** Forget cached values (after a save; tests). */
export function clearSettingsCache() {
  cache = null;
}

/** Every setting, cached for 15 s per process. */
export async function loadSettings(db: DbOrTx, now = Date.now()): Promise<Settings> {
  if (cache && now - cache.at < SETTINGS_CACHE_MS) return cache.values;
  const rows = await db
    .select({ key: appSettings.key, value: appSettings.value })
    .from(appSettings)
    .where(inArray(appSettings.key, SETTING_KEYS));
  const stored = new Map(rows.map((r) => [r.key, r.value]));
  const values = Object.fromEntries(
    SETTING_KEYS.map((k) => [k, settingValue(k, stored.get(k))]),
  ) as Settings;
  cache = { at: now, values };
  return values;
}

export async function getSetting(db: DbOrTx, key: SettingKey): Promise<number> {
  return (await loadSettings(db))[key];
}

export function createSettingsAdminService({ db }: { db: Db }) {
  async function list() {
    const rows = await db.select().from(appSettings).where(inArray(appSettings.key, SETTING_KEYS));
    const byKey = new Map(rows.map((r) => [r.key, r]));
    return SETTING_KEYS.map((key) => {
      const row = byKey.get(key);
      return {
        key,
        ...SETTINGS[key],
        value: settingValue(key, row?.value),
        overridden: row !== undefined,
        version: row?.version ?? 0,
        updatedAt: row?.updatedAt ?? null,
        updatedBy: row?.updatedBy ?? null,
      };
    });
  }

  return {
    list,

    /**
     * Saves a value (null = back to the default). `version` is the one shown in the list (0 for a
     * default): a different current version means someone else saved first.
     */
    async save(
      key: SettingKey,
      body: { value: number | null; version: number; reason: string },
      ctx: AuditContext,
    ) {
      const spec = SETTINGS[key];
      if (body.value !== null && (body.value < spec.min || body.value > spec.max)) {
        throw SettingsErrors.invalid(key, `Must be between ${spec.min} and ${spec.max}`);
      }
      await db.transaction(async (tx) => {
        const [row] = await tx
          .select()
          .from(appSettings)
          .where(eq(appSettings.key, key))
          .limit(1)
          .for('update');
        if ((row?.version ?? 0) !== body.version) {
          throw SettingsErrors.versionConflict(key, row?.version ?? 0);
        }
        const before = settingValue(key, row?.value);
        const after = body.value ?? spec.default;
        clearSettingsCache();
        const current = await loadSettings(tx);
        const problem = crossCheck({ ...current, [key]: after });
        if (problem) throw SettingsErrors.invalid(key, problem);
        if (body.value === null) {
          if (row) await tx.delete(appSettings).where(eq(appSettings.key, key));
        } else if (row) {
          await tx
            .update(appSettings)
            .set({
              value: body.value,
              version: row.version + 1,
              updatedAt: new Date(),
              updatedBy: ctx.actorUserId ?? null,
            })
            .where(eq(appSettings.key, key));
        } else {
          await tx.insert(appSettings).values({
            key,
            value: body.value,
            version: 1,
            updatedBy: ctx.actorUserId ?? null,
          });
        }
        await recordAudit(tx, ctx, {
          action: 'admin.setting_changed',
          entity: 'app_setting',
          entityId: key,
          before: { value: before },
          after: { value: after },
          reason: body.reason,
        });
      });
      clearSettingsCache();
      return (await list()).find((s) => s.key === key)!;
    },
  };
}

export type SettingsAdminService = ReturnType<typeof createSettingsAdminService>;

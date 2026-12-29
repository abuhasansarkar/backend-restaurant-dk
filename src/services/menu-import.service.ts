import { and, eq, inArray, isNotNull, isNull, notInArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../config/db.js';
import {
  ALLERGEN_CODES,
  ALLERGEN_LEVELS,
  DEFAULT_VAT_RATE_BP,
  DIETARY_LABELS,
  MAX_PRICE_ORE,
  MENU_LIMITS,
} from '../config/menu.js';
import {
  itemVariants,
  menuCategories,
  menuImports,
  menuItemAllergens,
  menuItemModifierGroups,
  menuItems,
  modifierGroups,
  modifierOptions,
} from '../models/menu.js';
import type { DbOrTx } from '../repositories/users.repository.js';
import { AppError } from '../utils/errors.js';
import { parseCsv } from '../utils/csv.js';
import type { AuditContext } from './audit.service.js';
import type { MenuScope, MenuService } from './menu.service.js';

/*
 * Menu import (F08 §5): JSON (full tree incl. modifier groups) or CSV (one row per item).
 * Idempotent: items are matched by SKU, categories by Danish name, modifier groups by code,
 * variants and options by Danish name. A file with any error is refused as a whole.
 */

const name = z.string().trim().min(1).max(120);
const description = z.string().trim().max(500).nullish();
const price = z.number().int().min(0).max(MAX_PRICE_ORE);
const hm = z.string().regex(/^(([01]\d|2[0-3]):[0-5]\d|24:00)$/);

const importItem = z.object({
  sku: z.string().trim().min(1).max(64),
  nameDa: name,
  nameEn: name.nullish(),
  descriptionDa: description,
  descriptionEn: description,
  priceOre: price,
  vatRateBp: z.number().int().min(0).max(2500).optional(),
  dietaryFlags: z.array(z.enum(DIETARY_LABELS)).optional(),
  /** "none" = declared allergen-free; omitted = not declared (the item stays hidden). */
  allergens: z
    .union([
      z.literal('none'),
      z.array(z.object({ code: z.enum(ALLERGEN_CODES), level: z.enum(ALLERGEN_LEVELS) })),
    ])
    .optional(),
  variants: z
    .array(
      z.object({
        nameDa: name,
        nameEn: name.nullish(),
        priceOre: price,
        isDefault: z.boolean().optional(),
      }),
    )
    .max(MENU_LIMITS.variantsPerItem)
    .optional(),
  modifierGroups: z.array(z.string().max(40)).max(MENU_LIMITS.groupsPerItem).optional(),
  deliveryAllowed: z.boolean().optional(),
  pickupAllowed: z.boolean().optional(),
  minAge: z.union([z.literal(16), z.literal(18)]).optional(),
});

const importGroup = z
  .object({
    code: z.string().regex(/^[a-z0-9_-]{1,40}$/),
    nameDa: name,
    nameEn: name.nullish(),
    minSelect: z.number().int().min(0),
    maxSelect: z.number().int().min(1),
    options: z
      .array(
        z.object({
          nameDa: name,
          nameEn: name.nullish(),
          priceDeltaOre: z.number().int().min(-MAX_PRICE_ORE).max(MAX_PRICE_ORE).optional(),
        }),
      )
      .min(1)
      .max(MENU_LIMITS.optionsPerGroup),
  })
  .refine((g) => g.maxSelect >= g.minSelect && g.options.length >= g.minSelect, {
    message: 'MODIFIER_RULE_INVALID: maxSelect ≥ minSelect and at least minSelect options',
  });

export const menuImportSchema = z.object({
  modifierGroups: z.array(importGroup).max(200).default([]),
  categories: z
    .array(
      z.object({
        nameDa: name,
        nameEn: name.nullish(),
        availableWindow: z.object({ from: hm, until: hm }).nullish(),
        items: z.array(importItem).max(MENU_LIMITS.itemsPerRestaurant),
      }),
    )
    .min(1)
    .max(MENU_LIMITS.categoriesPerRestaurant),
});

export type MenuImport = z.infer<typeof menuImportSchema>;
export interface ImportError {
  row?: number;
  path?: string;
  message: string;
}

const yes = (v: string) => /^(1|ja|yes|true|y|x)$/i.test(v.trim());

/** "89", "89,50", "89.50", "1.089,00" (kr) → øre. */
export function parseKroner(value: string): number | null {
  let v = value.trim().replace(/\s|kr\.?/gi, '');
  if (!v) return null;
  if (/^\d{1,3}(\.\d{3})+(,\d{1,2})?$/.test(v)) v = v.replace(/\./g, '').replace(',', '.');
  else v = v.replace(',', '.');
  if (!/^-?\d+(\.\d{1,2})?$/.test(v)) return null;
  return Math.round(Number(v) * 100);
}

/**
 * CSV → the JSON import shape. Columns (header row, comma or semicolon, UTF-8, BOM ok):
 * category, sku, name_da, price (kr) — required; name_en, description_da, description_en,
 * vat_percent, allergens ("none" or "milk;gluten:may_contain"), dietary ("vegetarian;spicy_1"),
 * variants ("Lille=79;Stor=99*", * marks the default), modifier_groups (codes, ";"),
 * delivery, pickup (yes/no).
 */
export function csvToImport(text: string): { data: unknown; errors: ImportError[] } {
  const rows = parseCsv(text).filter((r) => r.some((c) => c.trim() !== ''));
  const errors: ImportError[] = [];
  if (rows.length < 2) return { data: null, errors: [{ message: 'The file has no item rows' }] };
  const header = rows[0]!.map((h) => h.trim().toLowerCase());
  for (const required of ['category', 'sku', 'name_da', 'price']) {
    if (!header.includes(required)) errors.push({ message: `Missing column "${required}"` });
  }
  if (errors.length) return { data: null, errors };
  const col = (r: string[], n: string) =>
    header.indexOf(n) >= 0 ? (r[header.indexOf(n)] ?? '').trim() : '';
  const categories = new Map<string, { nameDa: string; items: unknown[] }>();

  rows.slice(1).forEach((r, i) => {
    const row = i + 2;
    const priceOre = parseKroner(col(r, 'price'));
    if (priceOre === null) errors.push({ row, message: 'price is not a valid amount' });
    const item: Record<string, unknown> = {
      sku: col(r, 'sku'),
      nameDa: col(r, 'name_da'),
      nameEn: col(r, 'name_en') || null,
      descriptionDa: col(r, 'description_da') || null,
      descriptionEn: col(r, 'description_en') || null,
      priceOre: priceOre ?? 0,
    };
    const vat = col(r, 'vat_percent');
    if (vat) item.vatRateBp = Math.round(Number(vat.replace(',', '.')) * 100);
    const allergenText = col(r, 'allergens');
    if (allergenText) {
      item.allergens = /^(none|ingen)$/i.test(allergenText)
        ? 'none'
        : allergenText
            .split(/[;|]/)
            .map((s) => s.trim())
            .filter(Boolean)
            .map((s) => {
              const [code, level] = s.split(':').map((p) => p.trim().toLowerCase());
              return { code, level: level || 'contains' };
            });
    }
    const dietary = col(r, 'dietary');
    if (dietary)
      item.dietaryFlags = dietary
        .split(/[;|]/)
        .map((s) => s.trim())
        .filter(Boolean);
    const variants = col(r, 'variants');
    if (variants) {
      item.variants = variants
        .split(/[;|]/)
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => {
          const [vName = '', vPrice = ''] = s.split('=');
          const isDefault = vPrice.trim().endsWith('*');
          const vOre = parseKroner(vPrice.replace('*', ''));
          if (vOre === null) errors.push({ row, message: `variant "${vName}" has no valid price` });
          return { nameDa: vName.trim(), priceOre: vOre ?? 0, isDefault };
        });
    }
    const groups = col(r, 'modifier_groups');
    if (groups)
      item.modifierGroups = groups
        .split(/[;|]/)
        .map((s) => s.trim())
        .filter(Boolean);
    if (col(r, 'delivery')) item.deliveryAllowed = yes(col(r, 'delivery'));
    if (col(r, 'pickup')) item.pickupAllowed = yes(col(r, 'pickup'));
    if (col(r, 'min_age')) item.minAge = Number(col(r, 'min_age')) as 16 | 18;

    const categoryName = col(r, 'category');
    if (!categoryName) errors.push({ row, message: 'category is empty' });
    const key = categoryName.toLowerCase();
    if (!categories.has(key)) categories.set(key, { nameDa: categoryName, items: [] });
    categories.get(key)!.items.push({ ...item, __row: row });
  });
  return { data: { modifierGroups: [], categories: [...categories.values()] }, errors };
}

/** Schema + cross-row checks. Row numbers come from CSV (`__row`) when present. */
export function validateImport(raw: unknown): { data: MenuImport | null; errors: ImportError[] } {
  const rowOf = (path: PropertyKey[]): number | undefined => {
    if (path[0] !== 'categories' || path[2] !== 'items') return undefined;
    const cats = (raw as { categories?: { items?: { __row?: number }[] }[] }).categories;
    return cats?.[Number(path[1])]?.items?.[Number(path[3])]?.__row;
  };
  const parsed = menuImportSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      data: null,
      errors: parsed.error.issues.slice(0, 100).map((i) => ({
        row: rowOf(i.path),
        path: i.path.join('.'),
        message: i.message,
      })),
    };
  }
  const data = parsed.data;
  const errors: ImportError[] = [];
  const skus = new Set<string>();
  let total = 0;
  data.categories.forEach((c, ci) =>
    c.items.forEach((item, ii) => {
      total++;
      const where = {
        row: rowOf(['categories', ci, 'items', ii]),
        path: `categories.${ci}.items.${ii}`,
      };
      if (skus.has(item.sku)) errors.push({ ...where, message: `duplicate sku "${item.sku}"` });
      skus.add(item.sku);
      if ((item.variants?.filter((v) => v.isDefault).length ?? 0) > 1) {
        errors.push({ ...where, message: 'VARIANT_DEFAULT_REQUIRED: only one default variant' });
      }
      if (item.deliveryAllowed === false && item.pickupAllowed === false) {
        errors.push({ ...where, message: 'allow delivery or pickup' });
      }
      if (
        Array.isArray(item.allergens) &&
        new Set(item.allergens.map((a) => a.code)).size !== item.allergens.length
      ) {
        errors.push({ ...where, message: 'duplicate allergen' });
      }
    }),
  );
  if (total > MENU_LIMITS.itemsPerRestaurant) {
    errors.push({ message: `At most ${MENU_LIMITS.itemsPerRestaurant} items` });
  }
  return { data: errors.length ? null : data, errors };
}

export interface ImportSummary {
  categories: { created: number; updated: number };
  modifierGroups: { created: number; updated: number };
  items: { created: number; updated: number; unchanged: number; deleted: number };
  undeclaredAllergens: number;
}

class DryRunRollback extends Error {
  constructor(public readonly summary: ImportSummary) {
    super('dry run');
  }
}

/** Replaces children matched by Danish name: update, insert new, delete missing. */
async function syncByName<T extends { id: string; nameDa: string }>(
  existing: T[],
  wanted: { nameDa: string }[],
  ops: {
    update: (row: T, index: number) => Promise<unknown>;
    insert: (index: number) => Promise<unknown>;
    remove: (ids: string[]) => Promise<unknown>;
  },
) {
  const byName = new Map(existing.map((e) => [e.nameDa.toLowerCase(), e]));
  const kept = new Set<string>();
  for (const [i, w] of wanted.entries()) {
    const match = byName.get(w.nameDa.toLowerCase());
    if (match && !kept.has(match.id)) {
      kept.add(match.id);
      await ops.update(match, i);
    } else {
      await ops.insert(i);
    }
  }
  const removed = existing.filter((e) => !kept.has(e.id)).map((e) => e.id);
  if (removed.length) await ops.remove(removed);
}

async function applyImport(
  tx: DbOrTx,
  scope: MenuScope,
  data: MenuImport,
  mode: 'merge' | 'replace',
): Promise<ImportSummary> {
  const rid = scope.restaurantId;
  const summary: ImportSummary = {
    categories: { created: 0, updated: 0 },
    modifierGroups: { created: 0, updated: 0 },
    items: { created: 0, updated: 0, unchanged: 0, deleted: 0 },
    undeclaredAllergens: 0,
  };

  // Modifier groups by code (file first, then existing groups of the restaurant).
  const groupIds = new Map<string, string>();
  for (const g of data.modifierGroups) {
    const [current] = await tx
      .select()
      .from(modifierGroups)
      .where(and(eq(modifierGroups.restaurantId, rid), eq(modifierGroups.code, g.code)));
    let id: string;
    if (current) {
      id = current.id;
      await tx
        .update(modifierGroups)
        .set({ nameDa: g.nameDa, nameEn: g.nameEn ?? null, minSelect: 0, maxSelect: g.maxSelect })
        .where(eq(modifierGroups.id, id));
      summary.modifierGroups.updated++;
    } else {
      const [row] = await tx
        .insert(modifierGroups)
        .values({
          restaurantId: rid,
          code: g.code,
          nameDa: g.nameDa,
          nameEn: g.nameEn ?? null,
          minSelect: 0,
          maxSelect: g.maxSelect,
        })
        .returning();
      id = row!.id;
      summary.modifierGroups.created++;
    }
    const existing = await tx.select().from(modifierOptions).where(eq(modifierOptions.groupId, id));
    await syncByName(existing, g.options, {
      update: (row, i) =>
        tx
          .update(modifierOptions)
          .set({
            nameEn: g.options[i]!.nameEn ?? null,
            priceDeltaOre: g.options[i]!.priceDeltaOre ?? 0,
            sort: i,
          })
          .where(eq(modifierOptions.id, row.id)),
      insert: (i) =>
        tx.insert(modifierOptions).values({
          restaurantId: rid,
          groupId: id,
          nameDa: g.options[i]!.nameDa,
          nameEn: g.options[i]!.nameEn ?? null,
          priceDeltaOre: g.options[i]!.priceDeltaOre ?? 0,
          sort: i,
        }),
      remove: (ids) => tx.delete(modifierOptions).where(inArray(modifierOptions.id, ids)),
    });
    // min last, once the options exist (the check constraint only covers min ≤ max).
    await tx
      .update(modifierGroups)
      .set({ minSelect: g.minSelect })
      .where(eq(modifierGroups.id, id));
    groupIds.set(g.code, id);
  }
  const referenced = new Set(
    data.categories.flatMap((c) => c.items.flatMap((i) => i.modifierGroups ?? [])),
  );
  for (const code of referenced) {
    if (groupIds.has(code)) continue;
    const [row] = await tx
      .select({ id: modifierGroups.id })
      .from(modifierGroups)
      .where(and(eq(modifierGroups.restaurantId, rid), eq(modifierGroups.code, code)));
    if (!row)
      throw new AppError('IMPORT_INVALID', 400, 'Unknown modifier group', {
        errors: [{ message: `modifier group "${code}" does not exist` }],
      });
    groupIds.set(code, row.id);
  }

  const importedSkus: string[] = [];
  for (const [ci, c] of data.categories.entries()) {
    const [current] = await tx
      .select()
      .from(menuCategories)
      .where(
        and(
          eq(menuCategories.restaurantId, rid),
          isNull(menuCategories.deletedAt),
          sql`lower(${menuCategories.nameDa}) = lower(${c.nameDa})`,
        ),
      )
      .limit(1);
    let categoryId: string;
    const window = c.availableWindow
      ? { availableFrom: c.availableWindow.from, availableUntil: c.availableWindow.until }
      : {};
    if (current) {
      categoryId = current.id;
      await tx
        .update(menuCategories)
        .set({ ...(c.nameEn ? { nameEn: c.nameEn } : {}), ...window, sort: ci })
        .where(eq(menuCategories.id, categoryId));
      summary.categories.updated++;
    } else {
      const [row] = await tx
        .insert(menuCategories)
        .values({
          restaurantId: rid,
          nameDa: c.nameDa,
          nameEn: c.nameEn ?? null,
          ...window,
          sort: ci,
        })
        .returning();
      categoryId = row!.id;
      summary.categories.created++;
    }

    for (const [ii, item] of c.items.entries()) {
      importedSkus.push(item.sku);
      const values = {
        categoryId,
        nameDa: item.nameDa,
        nameEn: item.nameEn ?? null,
        descriptionDa: item.descriptionDa ?? null,
        descriptionEn: item.descriptionEn ?? null,
        basePriceOre: item.priceOre,
        vatRateBp: item.vatRateBp ?? DEFAULT_VAT_RATE_BP,
        dietaryFlags: item.dietaryFlags ?? [],
        deliveryAllowed: item.deliveryAllowed ?? true,
        pickupAllowed: item.pickupAllowed ?? true,
        // Left out: an existing item keeps its age limit.
        ...(item.minAge ? { minAge: item.minAge } : {}),
        sort: ii,
      };
      const [existing] = await tx
        .select()
        .from(menuItems)
        .where(
          and(
            eq(menuItems.restaurantId, rid),
            eq(menuItems.sku, item.sku),
            isNull(menuItems.deletedAt),
          ),
        );
      let itemId: string;
      if (existing) {
        itemId = existing.id;
        const changed = (Object.keys(values) as (keyof typeof values)[]).some(
          (k) => JSON.stringify(existing[k]) !== JSON.stringify(values[k]),
        );
        await tx.update(menuItems).set(values).where(eq(menuItems.id, itemId));
        if (changed) summary.items.updated++;
        else summary.items.unchanged++;
      } else {
        const [row] = await tx
          .insert(menuItems)
          .values({ restaurantId: rid, sku: item.sku, ...values })
          .returning();
        itemId = row!.id;
        summary.items.created++;
      }

      // Variants: matched by name; exactly one default.
      const wanted = (item.variants ?? []).map((v, i, all) => ({
        ...v,
        isDefault: all.some((x) => x.isDefault) ? !!v.isDefault : i === 0,
      }));
      const currentVariants = await tx
        .select()
        .from(itemVariants)
        .where(eq(itemVariants.itemId, itemId));
      await tx
        .update(itemVariants)
        .set({ isDefault: false })
        .where(eq(itemVariants.itemId, itemId));
      await syncByName(currentVariants, wanted, {
        update: (row, i) =>
          tx
            .update(itemVariants)
            .set({
              nameEn: wanted[i]!.nameEn ?? null,
              priceOre: wanted[i]!.priceOre,
              isDefault: wanted[i]!.isDefault,
              sort: i,
            })
            .where(eq(itemVariants.id, row.id)),
        insert: (i) =>
          tx.insert(itemVariants).values({
            restaurantId: rid,
            itemId,
            nameDa: wanted[i]!.nameDa,
            nameEn: wanted[i]!.nameEn ?? null,
            priceOre: wanted[i]!.priceOre,
            isDefault: wanted[i]!.isDefault,
            sort: i,
          }),
        remove: (ids) => tx.delete(itemVariants).where(inArray(itemVariants.id, ids)),
      });

      await tx.delete(menuItemModifierGroups).where(eq(menuItemModifierGroups.itemId, itemId));
      const codes = item.modifierGroups ?? [];
      if (codes.length) {
        await tx.insert(menuItemModifierGroups).values(
          codes.map((code, sort) => ({
            itemId,
            groupId: groupIds.get(code)!,
            restaurantId: rid,
            sort,
          })),
        );
      }

      if (item.allergens !== undefined) {
        await tx.delete(menuItemAllergens).where(eq(menuItemAllergens.itemId, itemId));
        if (Array.isArray(item.allergens) && item.allergens.length) {
          await tx.insert(menuItemAllergens).values(
            item.allergens.map((a) => ({
              itemId,
              restaurantId: rid,
              allergenCode: a.code,
              level: a.level,
            })),
          );
        }
        await tx
          .update(menuItems)
          .set({ allergensDeclaredAt: new Date() })
          .where(eq(menuItems.id, itemId));
      } else if (!existing?.allergensDeclaredAt) {
        summary.undeclaredAllergens++;
      }
    }
  }

  if (mode === 'replace') {
    const deleted = await tx
      .update(menuItems)
      .set({ deletedAt: new Date() })
      .where(
        and(
          eq(menuItems.restaurantId, rid),
          isNull(menuItems.deletedAt),
          isNotNull(menuItems.sku),
          notInArray(menuItems.sku, importedSkus),
        ),
      )
      .returning({ id: menuItems.id });
    summary.items.deleted = deleted.length;
  }

  const [total] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(menuItems)
    .where(and(eq(menuItems.restaurantId, rid), isNull(menuItems.deletedAt)));
  if ((total?.n ?? 0) > MENU_LIMITS.itemsPerRestaurant) {
    throw new AppError('LIMIT_REACHED', 409, 'Too many menu items');
  }
  return summary;
}

export function createMenuImportService({ db, menu }: { db: Db; menu: MenuService }) {
  return {
    async run(
      scope: MenuScope,
      input: { format: 'csv' | 'json'; body: unknown; dryRun: boolean; mode: 'merge' | 'replace' },
      ctx: AuditContext,
      userId: string | null,
    ) {
      let raw = input.body;
      const errors: ImportError[] = [];
      if (input.format === 'csv') {
        const converted = csvToImport(String(input.body));
        raw = converted.data;
        errors.push(...converted.errors);
      }
      // Report every problem in one pass. Rows that already failed CSV conversion skip their schema
      // errors, which would only repeat the same cause (e.g. an unparseable price).
      const validated = raw === null ? { data: null, errors: [] } : validateImport(raw);
      const csvRows = new Set(errors.map((e) => e.row));
      errors.push(...validated.errors.filter((e) => e.row === undefined || !csvRows.has(e.row)));
      if (errors.length || !validated.data) {
        await db.insert(menuImports).values({
          restaurantId: scope.restaurantId,
          format: input.format,
          status: 'failed',
          summary: { errors: errors.slice(0, 100) },
          createdBy: userId,
        });
        throw new AppError('IMPORT_INVALID', 400, 'The import has errors; nothing was changed', {
          errors: errors.slice(0, 100),
        });
      }
      const data = validated.data;

      let summary: ImportSummary;
      if (input.dryRun) {
        // The real import inside a rolled-back transaction: the diff is exact.
        try {
          await db.transaction(async (tx) => {
            throw new DryRunRollback(await applyImport(tx, scope, data, input.mode));
          });
          throw new Error('unreachable');
        } catch (err) {
          if (!(err instanceof DryRunRollback)) throw err;
          summary = err.summary;
        }
      } else {
        summary = await menu.change(scope, ctx, async (tx) => {
          const result = await applyImport(tx, scope, data, input.mode);
          return {
            result,
            audit: {
              action: 'menu.imported',
              entity: 'menu',
              entityId: scope.restaurantId,
              metadata: { format: input.format, mode: input.mode, ...result },
            },
          };
        });
      }
      const [record] = await db
        .insert(menuImports)
        .values({
          restaurantId: scope.restaurantId,
          format: input.format,
          status: input.dryRun ? 'dry_run' : 'applied',
          summary: { mode: input.mode, ...summary },
          createdBy: userId,
        })
        .returning();
      return { importId: record!.id, dryRun: input.dryRun, mode: input.mode, ...summary };
    },
  };
}

export type MenuImportService = ReturnType<typeof createMenuImportService>;

import { and, asc, count, eq, inArray, isNotNull, isNull, lte, max } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import type { Db } from '../config/db.js';
import { logger } from '../config/logger.js';
import { MENU_LIMITS, SOLD_OUT_RESET_HOUR } from '../config/menu.js';
import {
  allergens,
  itemVariants,
  menuCategories,
  menuItemAllergens,
  menuItemModifierGroups,
  menuItems,
  modifierGroups,
  modifierOptions,
  type ItemVariant,
  type MenuCategory,
  type MenuItem,
  type ModifierGroup,
  type ModifierOption,
} from '../models/menu.js';
import type { Media } from '../models/media.js';
import { restaurants } from '../models/merchants.js';
import type { DbOrTx } from '../repositories/users.repository.js';
import { AppError, Errors, getPgConstraint } from '../utils/errors.js';
import { addDays, copenhagenToUtc, toCopenhagenParts } from '../utils/time.js';
import type {
  AllergensBody,
  AvailabilityBody,
  CreateCategoryBody,
  CreateGroupBody,
  CreateItemBody,
  CreateOptionBody,
  CreateVariantBody,
  UpdateCategoryBody,
  UpdateGroupBody,
  UpdateItemBody,
  UpdateOptionBody,
  UpdateVariantBody,
} from '../validators/menu.validators.js';
import { recordAudit, type AuditContext } from './audit.service.js';
import { attachedMedia, attachMedia, detachMedia } from './media.service.js';
import { enqueueEvent } from './outbox.service.js';

/** The restaurant a menu operation works on (from tenantScope, or an admin route). */
export interface MenuScope {
  restaurantId: string;
  merchantId: string;
}

export const MENU_EVENTS = { changed: 'menu.changed' } as const;

const menuVersionKey = (restaurantId: string) => `menu:ver:${restaurantId}`;

/** Invalidates the cached public menu (F08 §7): cache keys include this version. */
export async function bumpMenuVersion(redis: Redis, restaurantId: string) {
  try {
    await redis.incr(menuVersionKey(restaurantId));
  } catch (err) {
    // The public cache TTL bounds staleness if Redis is briefly unavailable.
    logger.error({ err, restaurantId }, 'Menu cache version bump failed');
  }
}

export async function menuVersion(redis: Redis, restaurantId: string): Promise<string> {
  return (await redis.get(menuVersionKey(restaurantId))) ?? '0';
}

/** "Sold out for today": until 04:00 Copenhagen time on the next business morning. */
export function soldOutUntilEndOfDay(now = new Date()): Date {
  const local = toCopenhagenParts(now);
  const date = local.hour < SOLD_OUT_RESET_HOUR ? local.date : addDays(local.date, 1);
  return copenhagenToUtc(date, SOLD_OUT_RESET_HOUR * 60);
}

const hm = (t: string | null) => t && t.slice(0, 5);

/** Is a daily window (Copenhagen time, may cross midnight) open at `at`? No window = always. */
export function windowOpen(from: string | null, until: string | null, at: Date): boolean {
  if (!from || !until) return true;
  const { time } = toCopenhagenParts(at);
  const f = hm(from)!;
  const u = hm(until) === '24:00' ? '24:00' : hm(until)!;
  return f < u ? time >= f && time < u : time >= f || time < u;
}

/** Ends of expired "sold out" marks (also evaluated lazily). Returns affected restaurants. */
export async function clearExpiredSoldOut(db: Db, now = new Date()): Promise<string[]> {
  const rows = await db
    .update(menuItems)
    .set({ soldOutUntil: null })
    .where(and(isNotNull(menuItems.soldOutUntil), lte(menuItems.soldOutUntil, now)))
    .returning({ restaurantId: menuItems.restaurantId });
  return [...new Set(rows.map((r) => r.restaurantId))];
}

export interface EditorItem {
  item: MenuItem;
  variants: ItemVariant[];
  modifierGroupIds: string[];
  allergens: { code: string; level: string }[];
  image: Media | null;
}

export interface EditorGroup {
  group: ModifierGroup;
  options: ModifierOption[];
  usedByItems: number;
}

const ruleError = (message: string, details?: Record<string, unknown>) =>
  new AppError('MODIFIER_RULE_INVALID', 400, message, details);
const defaultError = (message: string) => new AppError('VARIANT_DEFAULT_REQUIRED', 409, message);

function mapUniqueErrors(err: unknown): never {
  const constraint = getPgConstraint(err);
  if (constraint === 'menu_items_sku_uq') {
    throw new AppError('SKU_TAKEN', 409, 'Another item already uses this SKU');
  }
  if (constraint === 'modifier_groups_code_uq') {
    throw new AppError('CODE_TAKEN', 409, 'Another modifier group already uses this code');
  }
  throw err;
}

export function createMenuService({ db, redis }: { db: Db; redis: Redis }) {
  /**
   * Runs a menu change: one transaction with the audit entry and a `menu.changed` outbox event,
   * then the public cache version bump after commit.
   */
  async function change<T>(
    scope: MenuScope,
    ctx: AuditContext,
    run: (tx: DbOrTx) => Promise<{
      result: T;
      audit: {
        action: string;
        entity: string;
        entityId: string;
        before?: Record<string, unknown> | null;
        after?: Record<string, unknown> | null;
        metadata?: Record<string, unknown>;
      } | null;
    }>,
  ): Promise<T> {
    let result: T;
    try {
      result = await db.transaction(async (tx) => {
        const [restaurant] = await tx
          .select({ id: restaurants.id, slug: restaurants.slug })
          .from(restaurants)
          .where(
            and(
              eq(restaurants.id, scope.restaurantId),
              eq(restaurants.merchantId, scope.merchantId),
            ),
          )
          .limit(1);
        if (!restaurant) throw Errors.notFound('Restaurant');
        const out = await run(tx);
        if (out.audit) {
          await recordAudit(tx, ctx, {
            ...out.audit,
            merchantId: scope.merchantId,
            restaurantId: scope.restaurantId,
          });
          await enqueueEvent(tx, {
            aggregate: 'restaurant',
            aggregateId: scope.restaurantId,
            eventType: MENU_EVENTS.changed,
            payload: {
              restaurantId: scope.restaurantId,
              merchantId: scope.merchantId,
              slug: restaurant.slug,
            },
          });
        }
        return out.result;
      });
    } catch (err) {
      mapUniqueErrors(err);
    }
    await bumpMenuVersion(redis, scope.restaurantId);
    return result;
  }

  // ---------- loaders (always filtered by restaurant) ----------

  async function category(tx: DbOrTx, scope: MenuScope, id: string) {
    const [row] = await tx
      .select()
      .from(menuCategories)
      .where(
        and(
          eq(menuCategories.id, id),
          eq(menuCategories.restaurantId, scope.restaurantId),
          isNull(menuCategories.deletedAt),
        ),
      )
      .limit(1);
    return row;
  }

  async function item(tx: DbOrTx, scope: MenuScope, id: string, lock = false) {
    const q = tx
      .select()
      .from(menuItems)
      .where(
        and(
          eq(menuItems.id, id),
          eq(menuItems.restaurantId, scope.restaurantId),
          isNull(menuItems.deletedAt),
        ),
      )
      .limit(1);
    const [row] = lock ? await q.for('update') : await q;
    if (!row) throw Errors.notFound('Menu item');
    return row;
  }

  async function group(tx: DbOrTx, scope: MenuScope, id: string) {
    const [row] = await tx
      .select()
      .from(modifierGroups)
      .where(and(eq(modifierGroups.id, id), eq(modifierGroups.restaurantId, scope.restaurantId)))
      .limit(1)
      .for('update');
    if (!row) throw Errors.notFound('Modifier group');
    return row;
  }

  async function optionCount(tx: DbOrTx, groupId: string) {
    const [row] = await tx
      .select({ n: count() })
      .from(modifierOptions)
      .where(eq(modifierOptions.groupId, groupId));
    return row?.n ?? 0;
  }

  async function usage(tx: DbOrTx, groupId: string) {
    const [row] = await tx
      .select({ n: count() })
      .from(menuItemModifierGroups)
      .innerJoin(menuItems, eq(menuItems.id, menuItemModifierGroups.itemId))
      .where(and(eq(menuItemModifierGroups.groupId, groupId), isNull(menuItems.deletedAt)));
    return row?.n ?? 0;
  }

  async function nextSort(
    tx: DbOrTx,
    table: typeof menuCategories | typeof modifierGroups,
    scope: MenuScope,
  ) {
    const [row] = await tx
      .select({ m: max(table.sort) })
      .from(table)
      .where(eq(table.restaurantId, scope.restaurantId));
    return (row?.m ?? -1) + 1;
  }

  async function assertGroups(tx: DbOrTx, scope: MenuScope, groupIds: string[]) {
    if (groupIds.length === 0) return;
    const found = await tx
      .select({ id: modifierGroups.id })
      .from(modifierGroups)
      .where(
        and(
          inArray(modifierGroups.id, groupIds),
          eq(modifierGroups.restaurantId, scope.restaurantId),
        ),
      );
    if (found.length !== groupIds.length) {
      throw new AppError('MODIFIER_GROUP_NOT_FOUND', 400, 'Unknown modifier group', {
        groupIds: groupIds.filter((id) => !found.some((f) => f.id === id)),
      });
    }
  }

  async function replaceGroups(tx: DbOrTx, scope: MenuScope, itemId: string, groupIds: string[]) {
    await assertGroups(tx, scope, groupIds);
    await tx.delete(menuItemModifierGroups).where(eq(menuItemModifierGroups.itemId, itemId));
    if (groupIds.length > 0) {
      await tx.insert(menuItemModifierGroups).values(
        groupIds.map((groupId, sort) => ({
          itemId,
          groupId,
          restaurantId: scope.restaurantId,
          sort,
        })),
      );
    }
  }

  async function itemAllergens(tx: DbOrTx, itemId: string) {
    return (
      await tx
        .select({ code: menuItemAllergens.allergenCode, level: menuItemAllergens.level })
        .from(menuItemAllergens)
        .where(eq(menuItemAllergens.itemId, itemId))
    )
      .map((a) => `${a.code}:${a.level}`)
      .sort();
  }

  /** ⚖️ An empty declaration must be confirmed explicitly (F08 §3). */
  async function declareAllergens(
    tx: DbOrTx,
    scope: MenuScope,
    itemId: string,
    body: AllergensBody,
  ) {
    if (body.items.length === 0 && body.confirmedNone !== true) {
      throw new AppError(
        'ALLERGENS_NOT_DECLARED',
        400,
        'Declare the allergens, or confirm that the item contains none (confirmedNone: true)',
      );
    }
    if (body.items.length > 0 && body.confirmedNone === true) {
      throw new AppError('ALLERGENS_NOT_DECLARED', 400, 'confirmedNone contradicts the list');
    }
    await tx.delete(menuItemAllergens).where(eq(menuItemAllergens.itemId, itemId));
    if (body.items.length > 0) {
      await tx.insert(menuItemAllergens).values(
        body.items.map((a) => ({
          itemId,
          restaurantId: scope.restaurantId,
          allergenCode: a.code,
          level: a.level,
        })),
      );
    }
    await tx
      .update(menuItems)
      .set({ allergensDeclaredAt: new Date() })
      .where(eq(menuItems.id, itemId));
  }

  async function setImage(tx: DbOrTx, scope: MenuScope, itemId: string, mediaId: string | null) {
    if (mediaId === null) return detachMedia(tx, 'menu_item', itemId);
    return attachMedia(tx, {
      mediaId,
      restaurantId: scope.restaurantId,
      type: 'menu_item',
      entityId: itemId,
    });
  }

  /** Variants: exactly one default when there are any. */
  function normaliseDefaults<T extends { isDefault?: boolean }>(variants: T[]) {
    const flagged = variants.filter((v) => v.isDefault).length;
    if (flagged > 1) throw defaultError('Only one variant can be the default');
    return variants.map((v, i) => ({ ...v, isDefault: flagged === 0 ? i === 0 : !!v.isDefault }));
  }

  const itemSnapshot = (i: MenuItem) => ({
    categoryId: i.categoryId,
    sku: i.sku,
    nameDa: i.nameDa,
    nameEn: i.nameEn,
    descriptionDa: i.descriptionDa,
    descriptionEn: i.descriptionEn,
    basePriceOre: i.basePriceOre,
    vatRateBp: i.vatRateBp,
    dietaryFlags: i.dietaryFlags,
    deliveryAllowed: i.deliveryAllowed,
    pickupAllowed: i.pickupAllowed,
    minAge: i.minAge,
  });

  async function assertOrder(current: string[], ids: string[]) {
    const a = [...current].sort().join();
    const b = [...ids].sort().join();
    if (a !== b) {
      throw new AppError('ORDER_MISMATCH', 400, 'The list must contain every id exactly once', {
        expected: current.length,
      });
    }
  }

  return {
    change,

    // ---------- read ----------

    /** The full editable tree for the merchant app (includes unavailable and undeclared items). */
    async getMenu(scope: MenuScope) {
      const [categories, items, groups] = await Promise.all([
        db
          .select()
          .from(menuCategories)
          .where(
            and(
              eq(menuCategories.restaurantId, scope.restaurantId),
              isNull(menuCategories.deletedAt),
            ),
          )
          .orderBy(asc(menuCategories.sort), asc(menuCategories.createdAt)),
        db
          .select()
          .from(menuItems)
          .where(and(eq(menuItems.restaurantId, scope.restaurantId), isNull(menuItems.deletedAt)))
          .orderBy(asc(menuItems.sort), asc(menuItems.createdAt)),
        db
          .select()
          .from(modifierGroups)
          .where(eq(modifierGroups.restaurantId, scope.restaurantId))
          .orderBy(asc(modifierGroups.sort), asc(modifierGroups.createdAt)),
      ]);
      const itemIds = items.map((i) => i.id);
      const [variants, links, itemAllergenRows, options, images] = await Promise.all([
        itemIds.length
          ? db
              .select()
              .from(itemVariants)
              .where(inArray(itemVariants.itemId, itemIds))
              .orderBy(asc(itemVariants.sort), asc(itemVariants.createdAt))
          : [],
        itemIds.length
          ? db
              .select()
              .from(menuItemModifierGroups)
              .where(inArray(menuItemModifierGroups.itemId, itemIds))
              .orderBy(asc(menuItemModifierGroups.sort))
          : [],
        itemIds.length
          ? db.select().from(menuItemAllergens).where(inArray(menuItemAllergens.itemId, itemIds))
          : [],
        db
          .select()
          .from(modifierOptions)
          .where(eq(modifierOptions.restaurantId, scope.restaurantId))
          .orderBy(asc(modifierOptions.sort), asc(modifierOptions.createdAt)),
        attachedMedia(db, 'menu_item', itemIds),
      ]);

      const editorItems: EditorItem[] = items.map((i) => ({
        item: i,
        variants: variants.filter((v) => v.itemId === i.id),
        modifierGroupIds: links.filter((l) => l.itemId === i.id).map((l) => l.groupId),
        allergens: itemAllergenRows
          .filter((a) => a.itemId === i.id)
          .map((a) => ({ code: a.allergenCode, level: a.level })),
        image: images.get(i.id) ?? null,
      }));
      const editorGroups: EditorGroup[] = groups.map((g) => ({
        group: g,
        options: options.filter((o) => o.groupId === g.id),
        usedByItems: links.filter((l) => l.groupId === g.id).length,
      }));
      return {
        categories: categories.map((c) => ({
          category: c,
          items: editorItems.filter((e) => e.item.categoryId === c.id),
        })),
        modifierGroups: editorGroups,
      };
    },

    /** One item as the editor shows it (after a change). */
    async getItem(scope: MenuScope, id: string): Promise<EditorItem> {
      const row = await item(db, scope, id);
      const [variants, links, allergenRows, images] = await Promise.all([
        db
          .select()
          .from(itemVariants)
          .where(eq(itemVariants.itemId, id))
          .orderBy(asc(itemVariants.sort), asc(itemVariants.createdAt)),
        db
          .select()
          .from(menuItemModifierGroups)
          .where(eq(menuItemModifierGroups.itemId, id))
          .orderBy(asc(menuItemModifierGroups.sort)),
        db.select().from(menuItemAllergens).where(eq(menuItemAllergens.itemId, id)),
        attachedMedia(db, 'menu_item', [id]),
      ]);
      return {
        item: row,
        variants,
        modifierGroupIds: links.map((l) => l.groupId),
        allergens: allergenRows.map((a) => ({ code: a.allergenCode, level: a.level })),
        image: images.get(id) ?? null,
      };
    },

    async getGroup(scope: MenuScope, id: string): Promise<EditorGroup> {
      const [row] = await db
        .select()
        .from(modifierGroups)
        .where(and(eq(modifierGroups.id, id), eq(modifierGroups.restaurantId, scope.restaurantId)));
      if (!row) throw Errors.notFound('Modifier group');
      const options = await db
        .select()
        .from(modifierOptions)
        .where(eq(modifierOptions.groupId, id))
        .orderBy(asc(modifierOptions.sort), asc(modifierOptions.createdAt));
      return { group: row, options, usedByItems: await usage(db, id) };
    },

    async listAllergens() {
      return db
        .select({ code: allergens.code, nameDa: allergens.nameDa, nameEn: allergens.nameEn })
        .from(allergens)
        .orderBy(asc(allergens.sort));
    },

    // ---------- categories ----------

    createCategory(scope: MenuScope, input: CreateCategoryBody, ctx: AuditContext) {
      return change(scope, ctx, async (tx) => {
        const [n] = await tx
          .select({ n: count() })
          .from(menuCategories)
          .where(
            and(
              eq(menuCategories.restaurantId, scope.restaurantId),
              isNull(menuCategories.deletedAt),
            ),
          );
        if ((n?.n ?? 0) >= MENU_LIMITS.categoriesPerRestaurant) {
          throw new AppError('LIMIT_REACHED', 409, 'Too many categories');
        }
        const [row] = await tx
          .insert(menuCategories)
          .values({
            restaurantId: scope.restaurantId,
            nameDa: input.nameDa,
            nameEn: input.nameEn ?? null,
            descriptionDa: input.descriptionDa ?? null,
            descriptionEn: input.descriptionEn ?? null,
            availableFrom: input.availableWindow?.from ?? null,
            availableUntil: input.availableWindow?.until ?? null,
            sort: await nextSort(tx, menuCategories, scope),
          })
          .returning();
        return {
          result: row!,
          audit: {
            action: 'menu.category_created',
            entity: 'menu_category',
            entityId: row!.id,
            after: { nameDa: row!.nameDa },
          },
        };
      });
    },

    updateCategory(scope: MenuScope, id: string, input: UpdateCategoryBody, ctx: AuditContext) {
      return change(scope, ctx, async (tx) => {
        const current = await category(tx, scope, id);
        if (!current) throw Errors.notFound('Category');
        const patch: Partial<MenuCategory> = {};
        if (input.nameDa !== undefined) patch.nameDa = input.nameDa;
        if (input.nameEn !== undefined) patch.nameEn = input.nameEn;
        if (input.descriptionDa !== undefined) patch.descriptionDa = input.descriptionDa;
        if (input.descriptionEn !== undefined) patch.descriptionEn = input.descriptionEn;
        if (input.availableWindow !== undefined) {
          patch.availableFrom = input.availableWindow?.from ?? null;
          patch.availableUntil = input.availableWindow?.until ?? null;
        }
        const [row] = await tx
          .update(menuCategories)
          .set(patch)
          .where(eq(menuCategories.id, id))
          .returning();
        const keys = Object.keys(patch) as (keyof MenuCategory)[];
        return {
          result: row!,
          audit: {
            action: 'menu.category_updated',
            entity: 'menu_category',
            entityId: id,
            before: Object.fromEntries(keys.map((k) => [k, current[k]])),
            after: Object.fromEntries(keys.map((k) => [k, row![k]])),
          },
        };
      });
    },

    deleteCategory(scope: MenuScope, id: string, ctx: AuditContext) {
      return change(scope, ctx, async (tx) => {
        const current = await category(tx, scope, id);
        if (!current) throw Errors.notFound('Category');
        const [n] = await tx
          .select({ n: count() })
          .from(menuItems)
          .where(and(eq(menuItems.categoryId, id), isNull(menuItems.deletedAt)));
        if ((n?.n ?? 0) > 0) {
          throw new AppError('CATEGORY_NOT_EMPTY', 409, 'Move or delete the items first', {
            items: n!.n,
          });
        }
        await tx
          .update(menuCategories)
          .set({ deletedAt: new Date() })
          .where(eq(menuCategories.id, id));
        return {
          result: undefined,
          audit: {
            action: 'menu.category_deleted',
            entity: 'menu_category',
            entityId: id,
            before: { nameDa: current.nameDa },
          },
        };
      });
    },

    orderCategories(scope: MenuScope, ids: string[], ctx: AuditContext) {
      return change(scope, ctx, async (tx) => {
        const current = await tx
          .select({ id: menuCategories.id })
          .from(menuCategories)
          .where(
            and(
              eq(menuCategories.restaurantId, scope.restaurantId),
              isNull(menuCategories.deletedAt),
            ),
          );
        await assertOrder(
          current.map((c) => c.id),
          ids,
        );
        for (const [sort, id] of ids.entries()) {
          await tx.update(menuCategories).set({ sort }).where(eq(menuCategories.id, id));
        }
        return {
          result: undefined,
          audit: {
            action: 'menu.categories_ordered',
            entity: 'menu',
            entityId: scope.restaurantId,
          },
        };
      });
    },

    orderItems(scope: MenuScope, categoryId: string, ids: string[], ctx: AuditContext) {
      return change(scope, ctx, async (tx) => {
        if (!(await category(tx, scope, categoryId))) throw Errors.notFound('Category');
        const current = await tx
          .select({ id: menuItems.id })
          .from(menuItems)
          .where(and(eq(menuItems.categoryId, categoryId), isNull(menuItems.deletedAt)));
        await assertOrder(
          current.map((c) => c.id),
          ids,
        );
        for (const [sort, id] of ids.entries()) {
          await tx.update(menuItems).set({ sort }).where(eq(menuItems.id, id));
        }
        return {
          result: undefined,
          audit: { action: 'menu.items_ordered', entity: 'menu_category', entityId: categoryId },
        };
      });
    },

    // ---------- items ----------

    createItem(scope: MenuScope, input: CreateItemBody, ctx: AuditContext) {
      return change(scope, ctx, async (tx) => {
        if (!(await category(tx, scope, input.categoryId))) {
          throw new AppError('CATEGORY_NOT_FOUND', 400, 'Unknown category');
        }
        const [n] = await tx
          .select({ n: count() })
          .from(menuItems)
          .where(and(eq(menuItems.restaurantId, scope.restaurantId), isNull(menuItems.deletedAt)));
        if ((n?.n ?? 0) >= MENU_LIMITS.itemsPerRestaurant) {
          throw new AppError('LIMIT_REACHED', 409, 'Too many menu items');
        }
        const [sortRow] = await tx
          .select({ m: max(menuItems.sort) })
          .from(menuItems)
          .where(eq(menuItems.categoryId, input.categoryId));
        const [row] = await tx
          .insert(menuItems)
          .values({
            restaurantId: scope.restaurantId,
            categoryId: input.categoryId,
            sku: input.sku ?? null,
            nameDa: input.nameDa,
            nameEn: input.nameEn ?? null,
            descriptionDa: input.descriptionDa ?? null,
            descriptionEn: input.descriptionEn ?? null,
            basePriceOre: input.basePriceOre,
            vatRateBp: input.vatRateBp,
            dietaryFlags: input.dietaryFlags ?? [],
            minAge: input.minAge ?? null,
            deliveryAllowed: input.deliveryAllowed ?? true,
            pickupAllowed: input.pickupAllowed ?? true,
            sort: (sortRow?.m ?? -1) + 1,
          })
          .returning();
        const created = row!;
        if (input.variants?.length) {
          await tx.insert(itemVariants).values(
            normaliseDefaults(input.variants).map((v, sort) => ({
              restaurantId: scope.restaurantId,
              itemId: created.id,
              nameDa: v.nameDa,
              nameEn: v.nameEn ?? null,
              priceOre: v.priceOre,
              isDefault: v.isDefault,
              sort,
            })),
          );
        }
        if (input.modifierGroupIds?.length) {
          await replaceGroups(tx, scope, created.id, input.modifierGroupIds);
        }
        if (input.allergens) await declareAllergens(tx, scope, created.id, input.allergens);
        if (input.imageMediaId) await setImage(tx, scope, created.id, input.imageMediaId);
        return {
          result: created,
          audit: {
            action: 'menu.item_created',
            entity: 'menu_item',
            entityId: created.id,
            after: {
              ...itemSnapshot(created),
              variants: input.variants?.map((v) => `${v.nameDa}=${v.priceOre}`) ?? [],
            },
          },
        };
      });
    },

    updateItem(scope: MenuScope, id: string, input: UpdateItemBody, ctx: AuditContext) {
      return change(scope, ctx, async (tx) => {
        const current = await item(tx, scope, id, true);
        if (input.categoryId && input.categoryId !== current.categoryId) {
          if (!(await category(tx, scope, input.categoryId))) {
            throw new AppError('CATEGORY_NOT_FOUND', 400, 'Unknown category');
          }
        }
        const { imageMediaId, ...fields } = input;
        const next = { ...current, ...fields };
        if (!next.deliveryAllowed && !next.pickupAllowed) {
          throw new AppError('VALIDATION_FAILED', 400, 'Allow delivery or pickup');
        }
        let updated = current;
        if (Object.keys(fields).length > 0) {
          [updated] = (await tx
            .update(menuItems)
            .set(fields)
            .where(eq(menuItems.id, id))
            .returning()) as [MenuItem];
        }
        let imageChange: Record<string, unknown> = {};
        if (imageMediaId !== undefined) {
          await setImage(tx, scope, id, imageMediaId);
          imageChange = { imageMediaId };
        }
        const before = itemSnapshot(current);
        const after = itemSnapshot(updated);
        return {
          result: updated,
          audit: {
            // Price changes are visible in before/after (only changed fields are stored).
            action: 'menu.item_updated',
            entity: 'menu_item',
            entityId: id,
            before,
            after: { ...after, ...imageChange },
          },
        };
      });
    },

    deleteItem(scope: MenuScope, id: string, ctx: AuditContext) {
      return change(scope, ctx, async (tx) => {
        const current = await item(tx, scope, id, true);
        await tx.update(menuItems).set({ deletedAt: new Date() }).where(eq(menuItems.id, id));
        await detachMedia(tx, 'menu_item', id);
        return {
          result: undefined,
          audit: {
            action: 'menu.item_deleted',
            entity: 'menu_item',
            entityId: id,
            before: { nameDa: current.nameDa, sku: current.sku },
          },
        };
      });
    },

    setItemGroups(scope: MenuScope, itemId: string, groupIds: string[], ctx: AuditContext) {
      return change(scope, ctx, async (tx) => {
        await item(tx, scope, itemId, true);
        const before = (
          await tx
            .select({ groupId: menuItemModifierGroups.groupId })
            .from(menuItemModifierGroups)
            .where(eq(menuItemModifierGroups.itemId, itemId))
            .orderBy(asc(menuItemModifierGroups.sort))
        ).map((l) => l.groupId);
        await replaceGroups(tx, scope, itemId, groupIds);
        return {
          result: groupIds,
          audit: {
            action: 'menu.item_groups_set',
            entity: 'menu_item',
            entityId: itemId,
            before: { modifierGroupIds: before },
            after: { modifierGroupIds: groupIds },
          },
        };
      });
    },

    setAllergens(scope: MenuScope, itemId: string, body: AllergensBody, ctx: AuditContext) {
      return change(scope, ctx, async (tx) => {
        const current = await item(tx, scope, itemId, true);
        const before = await itemAllergens(tx, itemId);
        await declareAllergens(tx, scope, itemId, body);
        return {
          result: body.items,
          audit: {
            action: 'menu.item_allergens_declared',
            entity: 'menu_item',
            entityId: itemId,
            before: { allergens: current.allergensDeclaredAt ? before : null },
            after: { allergens: body.items.map((a) => `${a.code}:${a.level}`).sort() },
          },
        };
      });
    },

    /** Sold out / back in stock (cashier and kitchen too). */
    setItemAvailability(
      scope: MenuScope,
      itemId: string,
      body: AvailabilityBody,
      ctx: AuditContext,
    ) {
      return change(scope, ctx, async (tx) => {
        const current = await item(tx, scope, itemId, true);
        const patch: Partial<MenuItem> = {};
        if (body.isAvailable !== undefined) patch.isAvailable = body.isAvailable;
        if (body.soldOutUntil !== undefined) {
          if (body.soldOutUntil === null) patch.soldOutUntil = null;
          else if (body.soldOutUntil === 'today') patch.soldOutUntil = soldOutUntilEndOfDay();
          else {
            const until = new Date(body.soldOutUntil);
            const ms = until.getTime() - Date.now();
            if (ms <= 0 || ms > 31 * 24 * 3600_000) {
              throw new AppError('INVALID_SOLD_OUT_UNTIL', 400, 'Must be within the next 31 days');
            }
            patch.soldOutUntil = until;
          }
        }
        const [row] = await tx
          .update(menuItems)
          .set(patch)
          .where(eq(menuItems.id, itemId))
          .returning();
        return {
          result: row!,
          audit: {
            action: 'menu.item_availability_changed',
            entity: 'menu_item',
            entityId: itemId,
            before: { isAvailable: current.isAvailable, soldOutUntil: current.soldOutUntil },
            after: { isAvailable: row!.isAvailable, soldOutUntil: row!.soldOutUntil },
          },
        };
      });
    },

    // ---------- variants ----------

    createVariant(scope: MenuScope, itemId: string, input: CreateVariantBody, ctx: AuditContext) {
      return change(scope, ctx, async (tx) => {
        await item(tx, scope, itemId, true);
        const existing = await tx
          .select()
          .from(itemVariants)
          .where(eq(itemVariants.itemId, itemId));
        if (existing.length >= MENU_LIMITS.variantsPerItem) {
          throw new AppError('LIMIT_REACHED', 409, 'Too many variants');
        }
        const isDefault = existing.length === 0 || input.isDefault === true;
        if (isDefault) {
          await tx
            .update(itemVariants)
            .set({ isDefault: false })
            .where(eq(itemVariants.itemId, itemId));
        }
        const [row] = await tx
          .insert(itemVariants)
          .values({
            restaurantId: scope.restaurantId,
            itemId,
            nameDa: input.nameDa,
            nameEn: input.nameEn ?? null,
            priceOre: input.priceOre,
            isDefault,
            sort: existing.length,
          })
          .returning();
        return {
          result: row!,
          audit: {
            action: 'menu.variant_created',
            entity: 'menu_item',
            entityId: itemId,
            after: { variant: row!.nameDa, priceOre: row!.priceOre, isDefault },
          },
        };
      });
    },

    updateVariant(
      scope: MenuScope,
      itemId: string,
      variantId: string,
      input: UpdateVariantBody,
      ctx: AuditContext,
    ) {
      return change(scope, ctx, async (tx) => {
        await item(tx, scope, itemId, true);
        const [current] = await tx
          .select()
          .from(itemVariants)
          .where(and(eq(itemVariants.id, variantId), eq(itemVariants.itemId, itemId)));
        if (!current) throw Errors.notFound('Variant');
        if (input.isDefault === false && current.isDefault) {
          throw defaultError('Make another variant the default instead');
        }
        if (input.isDefault === true && !current.isDefault) {
          await tx
            .update(itemVariants)
            .set({ isDefault: false })
            .where(eq(itemVariants.itemId, itemId));
        }
        const [row] = await tx
          .update(itemVariants)
          .set(input)
          .where(eq(itemVariants.id, variantId))
          .returning();
        return {
          result: row!,
          audit: {
            action: 'menu.variant_updated',
            entity: 'menu_item',
            entityId: itemId,
            before: {
              variant: current.nameDa,
              priceOre: current.priceOre,
              isDefault: current.isDefault,
            },
            after: { variant: row!.nameDa, priceOre: row!.priceOre, isDefault: row!.isDefault },
            metadata: { variantId },
          },
        };
      });
    },

    deleteVariant(scope: MenuScope, itemId: string, variantId: string, ctx: AuditContext) {
      return change(scope, ctx, async (tx) => {
        await item(tx, scope, itemId, true);
        const all = await tx.select().from(itemVariants).where(eq(itemVariants.itemId, itemId));
        const current = all.find((v) => v.id === variantId);
        if (!current) throw Errors.notFound('Variant');
        if (current.isDefault && all.length > 1) {
          throw defaultError('Make another variant the default before deleting this one');
        }
        await tx.delete(itemVariants).where(eq(itemVariants.id, variantId));
        return {
          result: undefined,
          audit: {
            action: 'menu.variant_deleted',
            entity: 'menu_item',
            entityId: itemId,
            before: { variant: current.nameDa, priceOre: current.priceOre },
          },
        };
      });
    },

    // ---------- modifier groups and options ----------

    createGroup(scope: MenuScope, input: CreateGroupBody, ctx: AuditContext) {
      return change(scope, ctx, async (tx) => {
        if (input.maxSelect < input.minSelect) {
          throw ruleError('maxSelect must be at least minSelect');
        }
        if (input.minSelect > input.options.length) {
          throw ruleError('A group needs at least minSelect options', {
            minSelect: input.minSelect,
            options: input.options.length,
          });
        }
        const [row] = await tx
          .insert(modifierGroups)
          .values({
            restaurantId: scope.restaurantId,
            code: input.code ?? null,
            nameDa: input.nameDa,
            nameEn: input.nameEn ?? null,
            minSelect: input.minSelect,
            maxSelect: input.maxSelect,
            sort: await nextSort(tx, modifierGroups, scope),
          })
          .returning();
        const options = await tx
          .insert(modifierOptions)
          .values(
            input.options.map((o, sort) => ({
              restaurantId: scope.restaurantId,
              groupId: row!.id,
              nameDa: o.nameDa,
              nameEn: o.nameEn ?? null,
              priceDeltaOre: o.priceDeltaOre ?? 0,
              sort,
            })),
          )
          .returning();
        return {
          result: { group: row!, options, usedByItems: 0 } satisfies EditorGroup,
          audit: {
            action: 'menu.modifier_group_created',
            entity: 'modifier_group',
            entityId: row!.id,
            after: {
              nameDa: row!.nameDa,
              minSelect: row!.minSelect,
              maxSelect: row!.maxSelect,
              options: options.map((o) => `${o.nameDa}=${o.priceDeltaOre}`),
            },
          },
        };
      });
    },

    /** Applies to every item that uses the group; the response says how many (F08 §9). */
    updateGroup(scope: MenuScope, groupId: string, input: UpdateGroupBody, ctx: AuditContext) {
      return change(scope, ctx, async (tx) => {
        const current = await group(tx, scope, groupId);
        const minSelect = input.minSelect ?? current.minSelect;
        const maxSelect = input.maxSelect ?? current.maxSelect;
        if (maxSelect < minSelect) throw ruleError('maxSelect must be at least minSelect');
        const options = await optionCount(tx, groupId);
        if (minSelect > options) {
          throw ruleError('A group needs at least minSelect options', { minSelect, options });
        }
        const [row] = await tx
          .update(modifierGroups)
          .set(input)
          .where(eq(modifierGroups.id, groupId))
          .returning();
        const keys = Object.keys(input) as (keyof ModifierGroup)[];
        return {
          result: { group: row!, usedByItems: await usage(tx, groupId) },
          audit: {
            action: 'menu.modifier_group_updated',
            entity: 'modifier_group',
            entityId: groupId,
            before: Object.fromEntries(keys.map((k) => [k, current[k]])),
            after: Object.fromEntries(keys.map((k) => [k, row![k]])),
          },
        };
      });
    },

    deleteGroup(scope: MenuScope, groupId: string, ctx: AuditContext) {
      return change(scope, ctx, async (tx) => {
        const current = await group(tx, scope, groupId);
        const usedByItems = await usage(tx, groupId);
        await tx.delete(modifierGroups).where(eq(modifierGroups.id, groupId));
        return {
          result: { usedByItems },
          audit: {
            action: 'menu.modifier_group_deleted',
            entity: 'modifier_group',
            entityId: groupId,
            before: { nameDa: current.nameDa },
            metadata: { usedByItems },
          },
        };
      });
    },

    createOption(scope: MenuScope, groupId: string, input: CreateOptionBody, ctx: AuditContext) {
      return change(scope, ctx, async (tx) => {
        await group(tx, scope, groupId);
        const n = await optionCount(tx, groupId);
        if (n >= MENU_LIMITS.optionsPerGroup) {
          throw new AppError('LIMIT_REACHED', 409, 'Too many options');
        }
        const [row] = await tx
          .insert(modifierOptions)
          .values({
            restaurantId: scope.restaurantId,
            groupId,
            nameDa: input.nameDa,
            nameEn: input.nameEn ?? null,
            priceDeltaOre: input.priceDeltaOre ?? 0,
            sort: n,
          })
          .returning();
        return {
          result: row!,
          audit: {
            action: 'menu.modifier_option_created',
            entity: 'modifier_group',
            entityId: groupId,
            after: { option: row!.nameDa, priceDeltaOre: row!.priceDeltaOre },
          },
        };
      });
    },

    updateOption(
      scope: MenuScope,
      groupId: string,
      optionId: string,
      input: UpdateOptionBody,
      ctx: AuditContext,
    ) {
      return change(scope, ctx, async (tx) => {
        await group(tx, scope, groupId);
        const [current] = await tx
          .select()
          .from(modifierOptions)
          .where(and(eq(modifierOptions.id, optionId), eq(modifierOptions.groupId, groupId)));
        if (!current) throw Errors.notFound('Option');
        const [row] = await tx
          .update(modifierOptions)
          .set(input)
          .where(eq(modifierOptions.id, optionId))
          .returning();
        return {
          result: row!,
          audit: {
            action: 'menu.modifier_option_updated',
            entity: 'modifier_group',
            entityId: groupId,
            before: { option: current.nameDa, priceDeltaOre: current.priceDeltaOre },
            after: { option: row!.nameDa, priceDeltaOre: row!.priceDeltaOre },
            metadata: { optionId },
          },
        };
      });
    },

    deleteOption(scope: MenuScope, groupId: string, optionId: string, ctx: AuditContext) {
      return change(scope, ctx, async (tx) => {
        const g = await group(tx, scope, groupId);
        const [current] = await tx
          .select()
          .from(modifierOptions)
          .where(and(eq(modifierOptions.id, optionId), eq(modifierOptions.groupId, groupId)));
        if (!current) throw Errors.notFound('Option');
        const remaining = (await optionCount(tx, groupId)) - 1;
        if (remaining < Math.max(1, g.minSelect)) {
          throw ruleError('A group must keep at least one option and at least minSelect options', {
            minSelect: g.minSelect,
            remaining,
          });
        }
        await tx.delete(modifierOptions).where(eq(modifierOptions.id, optionId));
        return {
          result: undefined,
          audit: {
            action: 'menu.modifier_option_deleted',
            entity: 'modifier_group',
            entityId: groupId,
            before: { option: current.nameDa, priceDeltaOre: current.priceDeltaOre },
          },
        };
      });
    },

    setOptionAvailability(
      scope: MenuScope,
      optionId: string,
      isAvailable: boolean,
      ctx: AuditContext,
    ) {
      return change(scope, ctx, async (tx) => {
        const [current] = await tx
          .select()
          .from(modifierOptions)
          .where(
            and(
              eq(modifierOptions.id, optionId),
              eq(modifierOptions.restaurantId, scope.restaurantId),
            ),
          );
        if (!current) throw Errors.notFound('Option');
        const [row] = await tx
          .update(modifierOptions)
          .set({ isAvailable })
          .where(eq(modifierOptions.id, optionId))
          .returning();
        return {
          result: row!,
          audit: {
            action: 'menu.modifier_option_availability_changed',
            entity: 'modifier_group',
            entityId: current.groupId,
            before: { isAvailable: current.isAvailable },
            after: { isAvailable },
            metadata: { optionId, option: current.nameDa },
          },
        };
      });
    },
  };
}

export type MenuService = ReturnType<typeof createMenuService>;

/** For the go-live check (F08 §3): at least one item a customer could order. */
export async function hasPublishableItem(db: DbOrTx, restaurantId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: menuItems.id })
    .from(menuItems)
    .innerJoin(menuCategories, eq(menuCategories.id, menuItems.categoryId))
    .where(
      and(
        eq(menuItems.restaurantId, restaurantId),
        isNull(menuItems.deletedAt),
        isNull(menuCategories.deletedAt),
        eq(menuItems.isAvailable, true),
        isNotNull(menuItems.allergensDeclaredAt),
      ),
    )
    .limit(1);
  return !!row;
}

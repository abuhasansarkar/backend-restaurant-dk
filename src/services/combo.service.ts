import { and, asc, count, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { MAX_COMBOS_PER_RESTAURANT } from '../config/combos.js';
import type { Db } from '../config/db.js';
import { comboSlotChoices, comboSlots, combos, type Combo } from '../models/combos.js';
import { itemVariants, menuCategories, menuItems } from '../models/menu.js';
import type { Media } from '../models/media.js';
import { restaurants } from '../models/merchants.js';
import type { DbOrTx } from '../repositories/users.repository.js';
import { AppError, Errors } from '../utils/errors.js';
import type { CreateComboBody, UpdateComboBody } from '../validators/combo.validators.js';
import { recordAudit, type AuditContext } from './audit.service.js';
import { attachedMedia, attachMedia, detachMedia } from './media.service.js';
import { bumpMenuVersion, MENU_EVENTS, type MenuScope } from './menu.service.js';
import { enqueueEvent } from './outbox.service.js';
import { loadComboData } from './pricing.service.js';

/*
 * Combos / meal deals (F28), managed with the menu (`menu.read` / `menu.write`). Every change is
 * audited and emits `menu.changed` in its transaction; the public menu cache version is bumped
 * after commit, as for items.
 */

export const ComboErrors = {
  invalid: (path: string, message: string) =>
    new AppError('COMBO_INVALID', 400, message, { errors: [{ path, message }] }),
  limit: () =>
    new AppError(
      'COMBO_LIMIT',
      409,
      `A restaurant can have at most ${MAX_COMBOS_PER_RESTAURANT} combos`,
      { max: MAX_COMBOS_PER_RESTAURANT },
    ),
  versionConflict: (version: number) =>
    new AppError('VERSION_CONFLICT', 409, 'The combo was changed by someone else', { version }),
};

type SlotInput = CreateComboBody['slots'][number];

/** A choice's item as the merchant sees it (also when it can no longer be ordered). */
export interface ComboChoiceItem {
  id: string;
  nameDa: string;
  nameEn: string | null;
  deleted: boolean;
  /** Allergens declared: needed before the combo can be public. */
  declared: boolean;
}

export interface ComboDetail {
  combo: Combo;
  image: Media | null;
  slots: {
    slot: typeof comboSlots.$inferSelect;
    choices: {
      choice: typeof comboSlotChoices.$inferSelect;
      item: ComboChoiceItem | null;
      variant: { id: string; nameDa: string; nameEn: string | null } | null;
    }[];
  }[];
}

/** Slots and choices with the item and variant names (for the merchant). */
async function details(tx: DbOrTx, rows: Combo[]): Promise<ComboDetail[]> {
  const data = await loadComboData(
    tx,
    rows.map((c) => c.id),
  );
  const choices = [...data.choicesBySlot.values()].flat();
  const itemIds = [...new Set(choices.map((c) => c.itemId))];
  const variantIds = [...new Set(choices.flatMap((c) => (c.variantId ? [c.variantId] : [])))];
  const items = await (itemIds.length
    ? tx.select().from(menuItems).where(inArray(menuItems.id, itemIds))
    : Promise.resolve([]));
  const variants = await (variantIds.length
    ? tx.select().from(itemVariants).where(inArray(itemVariants.id, variantIds))
    : Promise.resolve([]));
  const images = await attachedMedia(
    tx,
    'combo',
    rows.map((c) => c.id),
  );
  return rows.map((combo) => ({
    combo,
    image: images.get(combo.id) ?? null,
    slots: (data.slotsByCombo.get(combo.id) ?? []).map((slot) => ({
      slot,
      choices: (data.choicesBySlot.get(slot.id) ?? []).map((choice) => {
        const item = items.find((i) => i.id === choice.itemId);
        const variant = variants.find((v) => v.id === choice.variantId);
        return {
          choice,
          item: item
            ? {
                id: item.id,
                nameDa: item.nameDa,
                nameEn: item.nameEn,
                deleted: item.deletedAt !== null,
                declared: item.allergensDeclaredAt !== null,
              }
            : null,
          variant: variant
            ? { id: variant.id, nameDa: variant.nameDa, nameEn: variant.nameEn }
            : null,
        };
      }),
    })),
  }));
}

/**
 * Checks what a combo refers to, inside the restaurant: the category, and every choice's item
 * (not deleted) and variant (of that item). Parts have no options in v1, so an item's option
 * groups (even required ones) are not asked inside a combo.
 * Items of another restaurant are "not found", like missing ones.
 */
async function checkRefs(
  tx: DbOrTx,
  restaurantId: string,
  input: { categoryId?: string | null; slots?: SlotInput[] },
) {
  if (input.categoryId) {
    const [category] = await tx
      .select({ id: menuCategories.id })
      .from(menuCategories)
      .where(
        and(
          eq(menuCategories.id, input.categoryId),
          eq(menuCategories.restaurantId, restaurantId),
          isNull(menuCategories.deletedAt),
        ),
      )
      .limit(1);
    if (!category) throw ComboErrors.invalid('categoryId', 'no such category');
  }
  if (!input.slots) return;
  const itemIds = [...new Set(input.slots.flatMap((s) => s.choices.map((c) => c.itemId)))];
  const items = await tx
    .select({ id: menuItems.id })
    .from(menuItems)
    .where(
      and(
        inArray(menuItems.id, itemIds),
        eq(menuItems.restaurantId, restaurantId),
        isNull(menuItems.deletedAt),
      ),
    );
  const variants = await tx
    .select({ id: itemVariants.id, itemId: itemVariants.itemId })
    .from(itemVariants)
    .where(and(inArray(itemVariants.itemId, itemIds), eq(itemVariants.restaurantId, restaurantId)));
  const known = new Set(items.map((i) => i.id));
  input.slots.forEach((s, i) =>
    s.choices.forEach((c, j) => {
      const path = `slots.${i}.choices.${j}`;
      if (!known.has(c.itemId)) throw ComboErrors.invalid(`${path}.itemId`, 'no such item');
      if (c.variantId && !variants.some((v) => v.id === c.variantId && v.itemId === c.itemId)) {
        throw ComboErrors.invalid(`${path}.variantId`, 'not a variant of this item');
      }
    }),
  );
}

async function insertSlots(tx: DbOrTx, restaurantId: string, comboId: string, slots: SlotInput[]) {
  for (const [sort, s] of slots.entries()) {
    const [slot] = await tx
      .insert(comboSlots)
      .values({
        restaurantId,
        comboId,
        nameDa: s.nameDa,
        nameEn: s.nameEn ?? null,
        minSelect: s.minSelect,
        maxSelect: s.maxSelect,
        allowRepeat: s.allowRepeat,
        sort,
      })
      .returning({ id: comboSlots.id });
    await tx.insert(comboSlotChoices).values(
      s.choices.map((c, i) => ({
        restaurantId,
        slotId: slot!.id,
        itemId: c.itemId,
        variantId: c.variantId ?? null,
        supplementOre: c.supplementOre,
        sort: i,
      })),
    );
  }
}

/** Sets (or with null removes) the combo's own photo. */
async function setImage(tx: DbOrTx, scope: MenuScope, comboId: string, mediaId: string | null) {
  if (mediaId === null) return detachMedia(tx, 'combo', comboId);
  return attachMedia(tx, {
    mediaId,
    restaurantId: scope.restaurantId,
    type: 'combo',
    entityId: comboId,
  });
}

/** What the audit log keeps of a combo. */
const audited = (d: ComboDetail) => ({
  nameDa: d.combo.nameDa,
  priceOre: d.combo.priceOre,
  isAvailable: d.combo.isAvailable,
  categoryId: d.combo.categoryId,
  version: d.combo.version,
  imageMediaId: d.image?.id ?? null,
  slots: d.slots.map((s) => ({
    nameDa: s.slot.nameDa,
    minSelect: s.slot.minSelect,
    maxSelect: s.slot.maxSelect,
    allowRepeat: s.slot.allowRepeat,
    choices: s.choices.map((c) => ({
      itemId: c.choice.itemId,
      variantId: c.choice.variantId,
      supplementOre: c.choice.supplementOre,
    })),
  })),
});

export function createComboService({ db, redis }: { db: Db; redis: Redis }) {
  /** Locks the restaurant, runs the change, audits it and emits `menu.changed`; then bumps the cache. */
  async function change(
    scope: MenuScope,
    ctx: AuditContext,
    run: (tx: DbOrTx) => Promise<{
      result: ComboDetail | null;
      action: string;
      entityId: string;
      before?: ComboDetail | null;
    }>,
  ): Promise<ComboDetail | null> {
    const result = await db.transaction(async (tx) => {
      const [restaurant] = await tx
        .select({ id: restaurants.id, slug: restaurants.slug })
        .from(restaurants)
        .where(
          and(eq(restaurants.id, scope.restaurantId), eq(restaurants.merchantId, scope.merchantId)),
        )
        .for('update');
      if (!restaurant) throw Errors.notFound('Restaurant');
      const out = await run(tx);
      await recordAudit(tx, ctx, {
        action: out.action,
        entity: 'combo',
        entityId: out.entityId,
        merchantId: scope.merchantId,
        restaurantId: scope.restaurantId,
        before: out.before ? audited(out.before) : null,
        after: out.result ? audited(out.result) : null,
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
      return out.result;
    });
    await bumpMenuVersion(redis, scope.restaurantId);
    return result;
  }

  async function load(tx: DbOrTx, scope: MenuScope, id: string, lock = false) {
    const q = tx
      .select()
      .from(combos)
      .where(
        and(
          eq(combos.id, id),
          eq(combos.restaurantId, scope.restaurantId),
          isNull(combos.deletedAt),
        ),
      )
      .limit(1);
    const [row] = lock ? await q.for('update') : await q;
    if (!row) throw Errors.notFound('Combo');
    return row;
  }

  async function detail(tx: DbOrTx, scope: MenuScope, id: string) {
    return (await details(tx, [await load(tx, scope, id)]))[0]!;
  }

  return {
    async list(scope: MenuScope): Promise<ComboDetail[]> {
      const rows = await db
        .select()
        .from(combos)
        .where(and(eq(combos.restaurantId, scope.restaurantId), isNull(combos.deletedAt)))
        .orderBy(asc(combos.sort), asc(combos.createdAt));
      return details(db, rows);
    },

    get: (scope: MenuScope, id: string) => detail(db, scope, id),

    async create(scope: MenuScope, input: CreateComboBody, ctx: AuditContext) {
      const out = await change(scope, ctx, async (tx) => {
        const [{ n } = { n: 0 }] = await tx
          .select({ n: count() })
          .from(combos)
          .where(and(eq(combos.restaurantId, scope.restaurantId), isNull(combos.deletedAt)));
        if (n >= MAX_COMBOS_PER_RESTAURANT) throw ComboErrors.limit();
        await checkRefs(tx, scope.restaurantId, input);
        const [row] = await tx
          .insert(combos)
          .values({
            restaurantId: scope.restaurantId,
            categoryId: input.categoryId ?? null,
            nameDa: input.nameDa,
            nameEn: input.nameEn ?? null,
            descriptionDa: input.descriptionDa ?? null,
            descriptionEn: input.descriptionEn ?? null,
            priceOre: input.priceOre,
            isAvailable: input.isAvailable ?? true,
            sort: input.sort ?? 0,
          })
          .returning();
        await insertSlots(tx, scope.restaurantId, row!.id, input.slots);
        if (input.imageMediaId) await setImage(tx, scope, row!.id, input.imageMediaId);
        const result = await detail(tx, scope, row!.id);
        return { result, action: 'combo.created', entityId: row!.id };
      });
      return out!;
    },

    async update(scope: MenuScope, id: string, input: UpdateComboBody, ctx: AuditContext) {
      const out = await change(scope, ctx, async (tx) => {
        const before = (await details(tx, [await load(tx, scope, id, true)]))[0]!;
        if (input.version !== before.combo.version) {
          throw ComboErrors.versionConflict(before.combo.version);
        }
        await checkRefs(tx, scope.restaurantId, input);
        const { version: _version, slots, imageMediaId, ...fields } = input;
        await tx
          .update(combos)
          .set({ ...fields, version: sql`${combos.version} + 1`, updatedAt: new Date() })
          .where(eq(combos.id, id));
        if (imageMediaId !== undefined) await setImage(tx, scope, id, imageMediaId);
        if (slots) {
          // The whole slot set is replaced; carts holding old picks get CHOICE_REMOVED.
          await tx.delete(comboSlots).where(eq(comboSlots.comboId, id));
          await insertSlots(tx, scope.restaurantId, id, slots);
        }
        const result = await detail(tx, scope, id);
        return { result, before, action: 'combo.updated', entityId: id };
      });
      return out!;
    },

    async setAvailability(scope: MenuScope, id: string, isAvailable: boolean, ctx: AuditContext) {
      const out = await change(scope, ctx, async (tx) => {
        const before = (await details(tx, [await load(tx, scope, id, true)]))[0]!;
        await tx
          .update(combos)
          .set({ isAvailable, version: sql`${combos.version} + 1`, updatedAt: new Date() })
          .where(eq(combos.id, id));
        const result = await detail(tx, scope, id);
        return { result, before, action: 'combo.availability_changed', entityId: id };
      });
      return out!;
    },

    /** Soft delete: placed orders keep their snapshot; carts flag the line. */
    async delete(scope: MenuScope, id: string, ctx: AuditContext) {
      await change(scope, ctx, async (tx) => {
        const before = (await details(tx, [await load(tx, scope, id, true)]))[0]!;
        await tx
          .update(combos)
          .set({ deletedAt: new Date(), updatedAt: new Date() })
          .where(eq(combos.id, id));
        await setImage(tx, scope, id, null);
        return { result: null, before, action: 'combo.deleted', entityId: id };
      });
    },
  };
}

export type ComboService = ReturnType<typeof createComboService>;

import { and, asc, eq, sql } from 'drizzle-orm';
import type { Db } from '../config/db.js';
import { GROUP_MAX_PARTICIPANTS } from '../config/group-orders.js';
import {
  carts,
  groupOrderParticipants,
  groupOrders,
  type Cart,
  type GroupOrder,
  type GroupOrderParticipant,
  type GroupOrderStatus,
} from '../models/cart.js';
import type { DbOrTx } from '../repositories/users.repository.js';
import { randomToken, sha256 } from '../utils/crypto.js';
import { AppError, Errors, getPgErrorCode } from '../utils/errors.js';
import type { UpdateCartItemBody } from '../validators/cart.validators.js';
import type { CartLineInput, CartOwner, CartService } from './cart.service.js';
import { orderableRestaurant, type PricedGroup } from './pricing.service.js';

/*
 * F39: a group order. The host shares a link to one restaurant of their cart; others join with a
 * name and add their own food. Everything lands in the host's cart, and the host checks out as
 * usual. Participants never see the host's address, phone or payment: only names, food and prices.
 */

export const GroupOrderErrors = {
  notFound: () =>
    new AppError('GROUP_ORDER_NOT_FOUND', 404, 'This group order is closed or already ordered'),
  locked: () =>
    new AppError('GROUP_ORDER_LOCKED', 409, 'The host has closed the list; ask them to open it'),
  full: () =>
    new AppError('GROUP_ORDER_FULL', 409, `At most ${GROUP_MAX_PARTICIPANTS} people can join`, {
      max: GROUP_MAX_PARTICIPANTS,
    }),
  nameTaken: () =>
    new AppError('GROUP_NAME_TAKEN', 409, 'Someone in this group already uses that name'),
  keyInvalid: () => new AppError('GROUP_KEY_INVALID', 403, 'Join the group order first'),
  wrongRestaurant: () =>
    new AppError('GROUP_WRONG_RESTAURANT', 409, 'This dish is from another restaurant'),
};

export interface SharedGroup {
  group: GroupOrder;
  restaurant: { id: string; slug: string | null; name: string | null };
  participants: GroupOrderParticipant[];
  /** Who is asking, when their key is known. */
  me: GroupOrderParticipant | null;
  priced: PricedGroup | null;
}

export function createGroupOrderService({
  db,
  carts: cartService,
}: {
  db: Db;
  carts: CartService;
}) {
  const cart = cartService.internals;

  /** The group behind a link and its cart; `lock` (every change) serialises with checkout. */
  async function open(tx: DbOrTx, token: string, now: Date, lock: boolean) {
    const [found] = await tx
      .select({ cartId: groupOrders.cartId })
      .from(groupOrders)
      .where(eq(groupOrders.token, token))
      .limit(1);
    if (!found) throw GroupOrderErrors.notFound();
    const q = tx
      .select()
      .from(carts)
      .where(
        and(
          eq(carts.id, found.cartId),
          sql`${carts.expiresAt} > ${now.toISOString()}::timestamptz`,
        ),
      )
      .limit(1);
    const [hostCart] = lock ? await q.for('update') : await q;
    // Read again under the lock: the host may just have ordered.
    const [group] = await tx
      .select()
      .from(groupOrders)
      .where(eq(groupOrders.token, token))
      .limit(1);
    if (!hostCart || !group) throw GroupOrderErrors.notFound();
    return { hostCart, group };
  }

  async function participantOf(tx: DbOrTx, group: GroupOrder, key: string | undefined) {
    if (!key) return null;
    const [row] = await tx
      .select()
      .from(groupOrderParticipants)
      .where(
        and(
          eq(groupOrderParticipants.groupId, group.id),
          eq(groupOrderParticipants.keyHash, sha256(key)),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  async function shared(
    tx: DbOrTx,
    hostCart: Cart,
    group: GroupOrder,
    me: GroupOrderParticipant | null,
    now: Date,
  ): Promise<SharedGroup> {
    const participants = await tx
      .select()
      .from(groupOrderParticipants)
      .where(eq(groupOrderParticipants.groupId, group.id))
      .orderBy(asc(groupOrderParticipants.createdAt));
    const restaurant = await orderableRestaurant(tx, group.restaurantId);
    const quote = await cart.quoteFor(tx, hostCart, now);
    return {
      group,
      restaurant: {
        id: group.restaurantId,
        slug: restaurant?.slug ?? null,
        name: restaurant?.name ?? null,
      },
      participants,
      me,
      priced: quote.groups.find((g) => g.restaurantId === group.restaurantId) ?? null,
    };
  }

  /** A participant's change to their own lines, while the list is open. */
  async function participate(
    token: string,
    key: string | undefined,
    now: Date,
    run: (
      tx: DbOrTx,
      hostCart: Cart,
      group: GroupOrder,
      me: GroupOrderParticipant,
    ) => Promise<void>,
  ) {
    return db.transaction(async (tx) => {
      const { hostCart, group } = await open(tx, token, now, true);
      const me = await participantOf(tx, group, key);
      if (!me) throw GroupOrderErrors.keyInvalid();
      if (group.status !== 'open') throw GroupOrderErrors.locked();
      await run(tx, hostCart, group, me);
      await cart.touch(tx, hostCart.id, now);
      return shared(tx, hostCart, group, me, now);
    });
  }

  const ofCart = (cartId: string, restaurantId: string) =>
    and(eq(groupOrders.cartId, cartId), eq(groupOrders.restaurantId, restaurantId));

  return {
    // ---------- the host ----------

    /** Starts a group order for one restaurant (or returns the running one with the same link). */
    async start(owner: CartOwner, restaurantId: string, hostName: string, now = new Date()) {
      return cart.change(owner, now, async (tx, hostCart) => {
        if (!(await orderableRestaurant(tx, restaurantId))) throw Errors.notFound('Restaurant');
        await tx
          .insert(groupOrders)
          .values({ cartId: hostCart.id, restaurantId, token: randomToken(16), hostName })
          .onConflictDoUpdate({
            target: [groupOrders.cartId, groupOrders.restaurantId],
            set: { hostName, updatedAt: now },
          });
      });
    },

    async setStatus(
      owner: CartOwner,
      restaurantId: string,
      status: GroupOrderStatus,
      now = new Date(),
    ) {
      return cart.changeExisting(owner, now, async (tx, hostCart) => {
        const rows = await tx
          .update(groupOrders)
          .set({ status, updatedAt: now })
          .where(ofCart(hostCart.id, restaurantId))
          .returning({ id: groupOrders.id });
        if (!rows.length) throw GroupOrderErrors.notFound();
      });
    },

    /** Ends the group order: the link stops working and the others' food leaves the cart. */
    async end(owner: CartOwner, restaurantId: string, now = new Date()) {
      return cart.changeExisting(owner, now, async (tx, hostCart) => {
        const rows = await tx
          .delete(groupOrders)
          .where(ofCart(hostCart.id, restaurantId))
          .returning({ id: groupOrders.id });
        if (!rows.length) throw GroupOrderErrors.notFound();
        await cart.dropEmptyGroup(tx, hostCart.id, restaurantId);
      });
    },

    /** Removes one person and their food. */
    async removeParticipant(
      owner: CartOwner,
      restaurantId: string,
      participantId: string,
      now = new Date(),
    ) {
      return cart.changeExisting(owner, now, async (tx, hostCart) => {
        const [group] = await tx
          .select()
          .from(groupOrders)
          .where(ofCart(hostCart.id, restaurantId))
          .limit(1);
        const rows = group
          ? await tx
              .delete(groupOrderParticipants)
              .where(
                and(
                  eq(groupOrderParticipants.id, participantId),
                  eq(groupOrderParticipants.groupId, group.id),
                ),
              )
              .returning({ id: groupOrderParticipants.id })
          : [];
        if (!rows.length) throw Errors.notFound('Participant');
        await cart.dropEmptyGroup(tx, hostCart.id, restaurantId);
      });
    },

    // ---------- people with the link ----------

    async get(token: string, key: string | undefined, now = new Date()) {
      const { hostCart, group } = await open(db, token, now, false);
      return shared(db, hostCart, group, await participantOf(db, group, key), now);
    },

    async join(token: string, name: string, now = new Date()) {
      try {
        return await db.transaction(async (tx) => {
          const { hostCart, group } = await open(tx, token, now, true);
          if (group.status !== 'open') throw GroupOrderErrors.locked();
          if (group.hostName.toLowerCase() === name.toLowerCase()) {
            throw GroupOrderErrors.nameTaken();
          }
          const [count] = await tx
            .select({ n: sql<number>`count(*)::int` })
            .from(groupOrderParticipants)
            .where(eq(groupOrderParticipants.groupId, group.id));
          if ((count?.n ?? 0) >= GROUP_MAX_PARTICIPANTS) throw GroupOrderErrors.full();
          const key = randomToken(24);
          const [me] = await tx
            .insert(groupOrderParticipants)
            .values({ groupId: group.id, name, keyHash: sha256(key), createdAt: now })
            .returning();
          await cart.touch(tx, hostCart.id, now);
          return { key, shared: await shared(tx, hostCart, group, me!, now) };
        });
      } catch (err) {
        if (getPgErrorCode(err) === '23505') throw GroupOrderErrors.nameTaken();
        throw err;
      }
    },

    async addItem(token: string, key: string | undefined, input: CartLineInput, now = new Date()) {
      return participate(token, key, now, async (tx, hostCart, group, me) => {
        const line = await cart.addLine(tx, hostCart, input, now, me.id);
        // The transaction rolls back: nothing of another restaurant stays in the host's cart.
        if (line.restaurantId !== group.restaurantId) throw GroupOrderErrors.wrongRestaurant();
      });
    },

    async updateItem(
      token: string,
      key: string | undefined,
      lineId: string,
      body: UpdateCartItemBody,
      now = new Date(),
    ) {
      return participate(token, key, now, async (tx, hostCart, _group, me) => {
        const line = await cart.ownLine(tx, hostCart, lineId);
        if (line.participantId !== me.id) throw Errors.notFound('Cart line');
        await cart.updateLine(tx, hostCart, line, body, now);
      });
    },

    async removeItem(token: string, key: string | undefined, lineId: string, now = new Date()) {
      return participate(token, key, now, async (tx, hostCart, _group, me) => {
        const line = await cart.ownLine(tx, hostCart, lineId);
        if (line.participantId !== me.id) throw Errors.notFound('Cart line');
        await cart.removeLine(tx, hostCart, line);
      });
    },
  };
}

export type GroupOrderService = ReturnType<typeof createGroupOrderService>;

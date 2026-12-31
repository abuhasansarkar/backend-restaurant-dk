import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { Db } from '../config/db.js';
import { ACTIVE_ASSIGNMENT_STATUSES, DELIVERY_EVENTS } from '../config/delivery.js';
import { couponRedemptions } from '../models/coupons.js';
import { deliveryAssignments } from '../models/delivery.js';
import { menuItemAllergens } from '../models/menu.js';
import {
  checkouts,
  isOnlineMethod,
  orderChanges,
  orderItemModifiers,
  orderItemProgress,
  orderItems,
  payments,
  restaurantOrders,
  visibleToRestaurant,
  type OrderChangeLine,
  type OrderItem,
  type OrderStatus,
  type RestaurantOrder,
} from '../models/orders.js';
import type { DbOrTx } from '../repositories/users.repository.js';
import { AppError, Errors } from '../utils/errors.js';
import { allocateProportional, vatBreakdown } from '../utils/vat.js';
import type { ChangeOrderBody } from '../validators/order.validators.js';
import { recordAudit, type AuditContext } from './audit.service.js';
import { ORDER_EVENTS, orderVat } from './checkout.service.js';
import { couponDiscountOre } from './coupon.service.js';
import { orderEventPayload } from './order-read.js';
import { OrderErrors, type OrderService, type StaffContext } from './order.service.js';
import { enqueueEvent } from './outbox.service.js';
import { itemAvailability, loadMenuData, strictestAge, unitPrice } from './pricing.service.js';

/*
 * F34: the restaurant cannot deliver part of an order. It takes a line off, lowers its quantity,
 * or (after agreeing with the customer) puts another dish in its place. The price never rises.
 * Cash orders get a lower total at once; for orders paid online the totals stay as paid and the
 * difference goes back through the payment provider (the worker, `refund_ore`).
 */

/** From placement until the food leaves the shop. */
export const CHANGEABLE_STATUSES: readonly OrderStatus[] = [
  'placed',
  'accepted',
  'preparing',
  'ready',
];

export const OrderChangeErrors = {
  notChangeable: (status: OrderStatus) =>
    new AppError('ORDER_NOT_CHANGEABLE', 409, 'The food has left or the order is finished', {
      status,
    }),
  empty: () =>
    new AppError(
      'ORDER_CHANGE_EMPTY',
      422,
      'An order needs at least one item left; reject or cancel the whole order instead',
    ),
  lineNotFound: (orderItemId: string) =>
    new AppError('ORDER_LINE_NOT_FOUND', 404, 'This line is not in the order', { orderItemId }),
  qty: (orderItemId: string, max: number) =>
    new AppError('ORDER_CHANGE_QTY', 422, 'The new quantity must be lower than what was ordered', {
      orderItemId,
      max,
    }),
  combo: (orderItemId: string) =>
    new AppError('ORDER_CHANGE_COMBO', 422, 'A combo can be removed or lowered, not replaced', {
      orderItemId,
    }),
  replacement: (orderItemId: string, reason: string) =>
    new AppError('REPLACEMENT_UNAVAILABLE', 422, 'This dish cannot be used as a replacement', {
      orderItemId,
      reason,
    }),
  notAgreed: () =>
    new AppError(
      'CUSTOMER_AGREEMENT_REQUIRED',
      422,
      'Ask the customer first; a replacement needs their agreement',
    ),
  alreadyPaid: () =>
    new AppError(
      'ORDER_ALREADY_PAID',
      409,
      'This order is already paid at the counter; record a refund instead',
    ),
};

/** VAT parts of a line: its own rate, or a combo's split scaled to the line's amount. */
export function lineVatParts(
  line: Pick<OrderItem, 'combo' | 'lineTotalOre' | 'vatRateBp'>,
): { rateBp: number; grossOre: number }[] {
  if (!line.combo) return [{ rateBp: line.vatRateBp, grossOre: line.lineTotalOre }];
  return [...allocateProportional(line.lineTotalOre, line.combo.vat)]
    .map(([rateBp, grossOre]) => ({ rateBp, grossOre }))
    .sort((a, b) => b.rateBp - a.rateBp);
}

const sum = (lines: { lineTotalOre: number }[]) => lines.reduce((s, l) => s + l.lineTotalOre, 0);

/** F42: the lines the order's coupon counts. */
const couponLines = (lines: OrderItem[]) => lines.filter((l) => l.couponEligible);

export function createOrderChangeService({ db, orders }: { db: Db; orders: OrderService }) {
  /** The dish that takes a line's place: orderable now, same kind of order, no higher age limit. */
  async function replacementFor(
    tx: DbOrTx,
    line: OrderItem,
    pick: { itemId: string; variantId?: string | null | undefined },
    order: Pick<
      RestaurantOrder,
      'restaurantId' | 'fulfilment' | 'minAge' | 'scheduledFor' | 'createdAt'
    >,
    now: Date,
  ) {
    // F42: at the price the customer would have had when they ordered (or for the time they chose).
    const orderTime = order.scheduledFor ?? order.createdAt;
    const menu = await loadMenuData(
      tx,
      [order.restaurantId],
      [pick.itemId],
      orderTime < now ? orderTime : now,
    );
    const found = itemAvailability(menu, order.restaurantId, pick.itemId, {
      at: now,
      fulfilment: order.fulfilment,
    });
    if (!found.ok) throw OrderChangeErrors.replacement(line.id, found.reason);
    const item = found.item;
    if ((item.minAge ?? 0) > (order.minAge ?? 0)) {
      throw OrderChangeErrors.replacement(line.id, 'AGE_RESTRICTED');
    }
    const variants = menu.variantsByItem.get(item.id) ?? [];
    const variant = pick.variantId
      ? variants.find((v) => v.id === pick.variantId)
      : (variants.find((v) => v.isDefault) ?? variants[0] ?? null);
    if (variant === undefined) throw OrderChangeErrors.replacement(line.id, 'VARIANT_REMOVED');
    const allergens = await tx
      .select({ code: menuItemAllergens.allergenCode, level: menuItemAllergens.level })
      .from(menuItemAllergens)
      .where(eq(menuItemAllergens.itemId, item.id))
      .orderBy(asc(menuItemAllergens.allergenCode));
    return { item, variant, allergens, price: unitPrice(menu, item, variant, 0, orderTime) };
  }

  return {
    async change(
      ctx: StaffContext,
      audit: AuditContext,
      orderId: string,
      body: ChangeOrderBody,
      now = new Date(),
    ) {
      await db.transaction(async (tx) => {
        const [order] = await tx
          .select()
          .from(restaurantOrders)
          .where(
            and(
              eq(restaurantOrders.id, orderId),
              eq(restaurantOrders.restaurantId, ctx.restaurantId),
              visibleToRestaurant(),
            ),
          )
          .limit(1)
          .for('update');
        if (!order) throw OrderErrors.notFound();
        if (order.version !== body.version) {
          throw OrderErrors.stateConflict({ status: order.status, version: order.version });
        }
        if (order.closedAt || !CHANGEABLE_STATUSES.includes(order.status)) {
          throw OrderChangeErrors.notChangeable(order.status);
        }
        const [payment] = await tx
          .select()
          .from(payments)
          .where(eq(payments.restaurantOrderId, order.id))
          .limit(1)
          .for('update');
        if (!payment) throw Errors.notFound('Payment');
        const online = isOnlineMethod(payment.method);
        if (!online && payment.status !== 'unpaid') throw OrderChangeErrors.alreadyPaid();

        const before = await tx
          .select()
          .from(orderItems)
          .where(eq(orderItems.restaurantOrderId, order.id))
          .orderBy(asc(orderItems.sort));
        const after = new Map(before.map((l) => [l.id, l]));
        const changed: OrderChangeLine[] = [];
        for (const edit of body.items) {
          const line = after.get(edit.orderItemId);
          if (!line) throw OrderChangeErrors.lineNotFound(edit.orderItemId);
          const base = { orderItemId: line.id, nameDa: line.nameDa, nameEn: line.nameEn };
          if (edit.replacement) {
            if (!body.customerAgreed) throw OrderChangeErrors.notAgreed();
            if (line.combo) throw OrderChangeErrors.combo(line.id);
            const { item, variant, allergens, price } = await replacementFor(
              tx,
              line,
              edit.replacement,
              order,
              now,
            );
            // Never dearer than what the customer ordered.
            const unitPriceOre = Math.min(line.unitPriceOre, price.unitPriceOre);
            const next: OrderItem = {
              ...line,
              itemId: item.id,
              nameDa: item.nameDa,
              nameEn: item.nameEn,
              variant: variant
                ? { id: variant.id, nameDa: variant.nameDa, nameEn: variant.nameEn }
                : null,
              unitPriceOre,
              lineTotalOre: unitPriceOre * line.qty,
              vatRateBp: item.vatRateBp,
              allergens,
              minAge: item.minAge,
              // Coupons go on counting the line, or not, as they did when it was ordered.
              normalUnitPriceOre: price.normalUnitPriceOre,
              offer: price.offer,
            };
            after.set(line.id, next);
            // The dish changed: its options are gone and the kitchen starts it again.
            await tx.delete(orderItemModifiers).where(eq(orderItemModifiers.orderItemId, line.id));
            await tx.delete(orderItemProgress).where(eq(orderItemProgress.orderItemId, line.id));
            changed.push({
              ...base,
              kind: 'replaced',
              qtyBefore: line.qty,
              qtyAfter: line.qty,
              savedOre: line.lineTotalOre - next.lineTotalOre,
              replacement: { itemId: item.id, nameDa: item.nameDa, nameEn: item.nameEn },
            });
            continue;
          }
          const qty = edit.qty!;
          if (qty >= line.qty) throw OrderChangeErrors.qty(line.id, line.qty - 1);
          if (qty === 0) after.delete(line.id);
          else after.set(line.id, { ...line, qty, lineTotalOre: line.unitPriceOre * qty });
          changed.push({
            ...base,
            kind: qty === 0 ? 'removed' : 'reduced',
            qtyBefore: line.qty,
            qtyAfter: qty,
            savedOre: line.unitPriceOre * (line.qty - qty),
            replacement: null,
          });
        }
        if (after.size === 0) throw OrderChangeErrors.empty();

        for (const line of before) {
          const next = after.get(line.id);
          if (!next) await tx.delete(orderItems).where(eq(orderItems.id, line.id));
          else if (next !== line) {
            const vat = lineVatParts(next);
            await tx
              .update(orderItems)
              .set({
                itemId: next.itemId,
                nameDa: next.nameDa,
                nameEn: next.nameEn,
                variant: next.variant,
                unitPriceOre: next.unitPriceOre,
                qty: next.qty,
                lineTotalOre: next.lineTotalOre,
                vatRateBp: next.vatRateBp,
                vatOre: vatBreakdown(vat).reduce((s, v) => s + v.vatOre, 0),
                ...(next.combo ? { combo: { ...next.combo, vat } } : {}),
                allergens: next.allergens,
                minAge: next.minAge,
                normalUnitPriceOre: next.normalUnitPriceOre,
                offer: next.offer,
              })
              .where(eq(orderItems.id, line.id));
          }
        }

        // The coupon stays, also below its minimum: the customer did not choose the change.
        const discount = (lines: OrderItem[]) =>
          order.couponSnapshot
            ? couponDiscountOre(order.couponSnapshot, sum(couponLines(lines)))
            : 0;
        const rest = [...after.values()];
        const [foodBefore, foodAfter] = [sum(before), sum(rest)];
        const discountAfter = discount(rest);
        const amountOre = foodBefore - discount(before) - (foodAfter - discountAfter);
        // Refunds of earlier changes may still be on their way.
        const [pending] = await tx
          .select({ ore: sql<number>`coalesce(sum(${orderChanges.refundOre}), 0)::int` })
          .from(orderChanges)
          .where(
            and(eq(orderChanges.restaurantOrderId, order.id), isNull(orderChanges.refundedAt)),
          );
        const refundableOre =
          payment.amountPaidOre - payment.amountRefundedOre - (pending?.ore ?? 0);
        const refundOre = online ? Math.max(0, Math.min(amountOre, refundableOre)) : 0;

        const [change] = await tx
          .insert(orderChanges)
          .values({
            restaurantOrderId: order.id,
            restaurantId: order.restaurantId,
            lines: changed,
            amountOre,
            refundOre,
            actorUserId: ctx.userId,
            actorRole: ctx.role,
            createdAt: now,
          })
          .returning();

        const totals = online
          ? {}
          : {
              itemsSubtotalOre: foodAfter,
              discountOre: discountAfter,
              totalOre: order.totalOre - amountOre,
              vatBreakdown: orderVat(
                rest.flatMap(lineVatParts),
                order.deliveryFeeOre,
                discountAfter,
                couponLines(rest).flatMap(lineVatParts),
              ),
            };
        const [updated] = await tx
          .update(restaurantOrders)
          .set({
            ...totals,
            minAge: strictestAge(rest.map((l) => l.minAge)),
            version: sql`${restaurantOrders.version} + 1`,
            updatedAt: now,
          })
          .where(eq(restaurantOrders.id, order.id))
          .returning();
        if (!online && amountOre > 0) {
          await tx
            .update(payments)
            .set({ amountDueOre: updated!.totalOre, updatedAt: now })
            .where(eq(payments.id, payment.id));
          await tx
            .update(checkouts)
            .set({ totalOre: sql`${checkouts.totalOre} - ${amountOre}` })
            .where(eq(checkouts.id, order.checkoutId));
          await tx
            .update(couponRedemptions)
            .set({ discountOre: updated!.discountOre })
            .where(eq(couponRedemptions.restaurantOrderId, order.id));
        }

        await recordAudit(tx, audit, {
          action: 'order.changed',
          entity: 'restaurant_order',
          entityId: order.id,
          restaurantId: order.restaurantId,
          before: { totalOre: order.totalOre },
          after: { totalOre: updated!.totalOre, amountOre, refundOre },
          metadata: { changeId: change!.id, lines: changed, customerAgreed: body.customerAgreed },
        });
        await enqueueEvent(tx, {
          aggregate: 'restaurant_order',
          aggregateId: order.id,
          eventType: ORDER_EVENTS.changed,
          payload: {
            ...orderEventPayload(updated!, order.status),
            changeId: change!.id,
            refundOre,
            // What the customer pays in the end (online: paid minus every refund, this one too).
            payableOre: online ? refundableOre - refundOre : updated!.totalOre,
          },
        });
        // A driver who already has the task sees the new amount to collect.
        const [assignment] = await tx
          .select()
          .from(deliveryAssignments)
          .where(
            and(
              eq(deliveryAssignments.restaurantOrderId, order.id),
              inArray(deliveryAssignments.status, [...ACTIVE_ASSIGNMENT_STATUSES]),
            ),
          );
        if (assignment) {
          await enqueueEvent(tx, {
            aggregate: 'delivery_assignment',
            aggregateId: assignment.id,
            eventType: DELIVERY_EVENTS.updated,
            payload: {
              assignmentId: assignment.id,
              orderId: order.id,
              restaurantId: assignment.restaurantId,
              driverUserId: assignment.driverUserId,
              status: assignment.status,
              version: assignment.version,
              orderStatus: order.status,
            },
          });
        }
      });
      return orders.get(ctx.restaurantId, orderId);
    },
  };
}

export type OrderChangeService = ReturnType<typeof createOrderChangeService>;

import type { OrderComboSnapshot } from '../config/combos.js';
import { comboLineView, lineOfferView } from './cart.view.js';
import type {
  CheckoutDetail,
  CheckoutIssue,
  CheckoutQuote,
  QuotedGroup,
} from '../services/checkout.service.js';
import { INFORMATIONAL_ISSUES, lineMinAge, type IssueCode } from '../services/pricing.service.js';

const iso = (d: Date | null | undefined) => d?.toISOString() ?? null;

const issueView = (i: CheckoutIssue) => ({
  ...i,
  blocking: !INFORMATIONAL_ISSUES.has(i.code as IssueCode),
  ...(i.nextOpenAt !== undefined ? { nextOpenAt: iso(i.nextOpenAt) } : {}),
});

const quotedGroupView = (g: QuotedGroup, online: ReadonlySet<string>) => {
  const p = g.priced;
  return {
    restaurant: {
      id: g.restaurantId,
      slug: p?.restaurant?.slug ?? null,
      name: p?.restaurant?.name ?? null,
    },
    fulfilment: p?.prefs.fulfilment ?? null,
    scheduledFor: iso(p?.prefs.scheduledFor),
    lines: (p?.lines ?? []).map((l) => ({
      lineId: l.line.id,
      itemId: l.line.itemId,
      comboId: l.line.comboId,
      nameDa: l.item?.nameDa ?? l.combo?.nameDa ?? null,
      nameEn: l.item?.nameEn ?? l.combo?.nameEn ?? null,
      variant: l.selection?.variant
        ? {
            id: l.selection.variant.id,
            nameDa: l.selection.variant.nameDa,
            nameEn: l.selection.variant.nameEn,
          }
        : null,
      options: (l.selection?.options ?? []).map((o) => ({
        id: o.id,
        nameDa: o.nameDa,
        nameEn: o.nameEn,
        priceDeltaOre: o.priceDeltaOre,
      })),
      combo: comboLineView(l),
      qty: l.line.qty,
      note: l.line.note,
      available: l.available,
      minAge: lineMinAge(l),
      unitPriceOre: l.unitPriceOre,
      lineTotalOre: l.lineTotalOre,
      offer: lineOfferView(l.selection),
    })),
    itemsSubtotalOre: p?.subtotalOre ?? 0,
    deliveryFeeOre: p?.deliveryFeeOre ?? 0,
    serviceFeeOre: 0,
    discountOre: g.discountOre,
    totalOre: g.totalOre,
    vatBreakdown: g.vat,
    /** F27: the code that applies, or why it does not (the group is then not orderable). */
    coupon: g.coupon
      ? {
          code: g.coupon.coupon.code,
          discountOre: g.coupon.discountOre,
          /** F42: items on offer in this group did not count for the coupon. */
          offersExcluded: !!p && p.couponSubtotalOre < p.subtotalOre,
        }
      : null,
    couponError: g.couponError
      ? {
          code: g.couponError.code,
          message: g.couponError.message,
          ...((g.couponError.details as { minSubtotalOre?: number } | undefined)?.minSubtotalOre !==
          undefined
            ? {
                minSubtotalOre: (g.couponError.details as { minSubtotalOre: number })
                  .minSubtotalOre,
              }
            : {}),
        }
      : null,
    minAge: g.minAge,
    minOrderOre: p?.minOrderOre ?? null,
    etaMin: p?.etaMin ?? null,
    etaMax: p?.etaMax ?? null,
    paymentMethods: p
      ? [
          p.prefs.fulfilment === 'delivery' ? 'pay_on_delivery' : 'pay_at_pickup',
          // F25: where the restaurant's payment account takes online payments.
          ...(online.has(g.restaurantId) ? ['online_card', 'online_mobilepay'] : []),
        ]
      : [],
    issues: g.issues.map(issueView),
    orderable: g.orderable,
  };
};

export const checkoutQuoteView = (q: CheckoutQuote) => ({
  groups: q.groups.map((g) => quotedGroupView(g, new Set(q.onlineRestaurantIds ?? []))),
  totalOre: q.totalOre,
  orderable: q.orderable,
});

type DetailOrder = CheckoutDetail['orders'][number];

/** F28: a combo as the order keeps it (no VAT split; that is on the order's `vatBreakdown`). */
export const orderComboView = (c: OrderComboSnapshot) => ({
  id: c.comboId,
  priceOre: c.priceOre,
  components: c.components.map((p) => ({
    slotId: p.slotId,
    slotNameDa: p.slotNameDa,
    slotNameEn: p.slotNameEn,
    choiceId: p.choiceId,
    itemId: p.itemId,
    nameDa: p.nameDa,
    nameEn: p.nameEn,
    variant: p.variant,
    qty: p.qty,
    supplementOre: p.supplementOre,
  })),
});

/** F34: what the restaurant changed, as the customer reads it. */
const changeView = (c: DetailOrder['changes'][number]) => ({
  id: c.id,
  at: c.createdAt.toISOString(),
  lines: c.lines.map((l) => ({
    kind: l.kind,
    nameDa: l.nameDa,
    nameEn: l.nameEn,
    qtyBefore: l.qtyBefore,
    qtyAfter: l.qtyAfter,
    savedOre: l.savedOre,
    replacement: l.replacement
      ? { nameDa: l.replacement.nameDa, nameEn: l.replacement.nameEn }
      : null,
  })),
  amountOre: c.amountOre,
  refundOre: c.refundOre,
  refundedAt: iso(c.refundedAt),
});

export const orderView = ({ order, slug, payment, items, changes }: DetailOrder) => ({
  id: order.id,
  orderNumber: order.orderNumber,
  restaurant: {
    id: order.restaurantId,
    slug,
    name: order.restaurantSnapshot.name,
    phone: order.restaurantSnapshot.phone,
    address: {
      street: order.restaurantSnapshot.street,
      postcode: order.restaurantSnapshot.postcode,
      city: order.restaurantSnapshot.city,
    },
    cvr: order.restaurantSnapshot.cvr,
  },
  status: order.status,
  /** Socket events carry it too: apply an event only if its version is newer. */
  version: order.version,
  fulfilment: order.fulfilment,
  scheduledFor: iso(order.scheduledFor),
  address: order.address ? { ...order.address, location: order.addressPoint } : null,
  note: order.note,
  /** F37: ID is checked when the order is handed over. */
  minAge: order.minAge,
  items: items.map(({ item, modifiers }) => ({
    id: item.id,
    itemId: item.itemId,
    /** F28: set on combo lines (then `itemId` is null), with the parts as ordered. */
    comboId: item.comboId,
    combo: item.combo ? orderComboView(item.combo) : null,
    nameDa: item.nameDa,
    nameEn: item.nameEn,
    variant: item.variant,
    options: modifiers.map((m) => ({
      id: m.optionId,
      nameDa: m.nameDa,
      nameEn: m.nameEn,
      priceDeltaOre: m.priceDeltaOre,
    })),
    qty: item.qty,
    unitPriceOre: item.unitPriceOre,
    lineTotalOre: item.lineTotalOre,
    /** F42: the offer it was bought on, as it was then. */
    offer: item.offer
      ? {
          nameDa: item.offer.nameDa,
          nameEn: item.offer.nameEn,
          beforeUnitPriceOre: item.offer.beforeUnitPriceOre,
        }
      : null,
    vatRateBp: item.vatRateBp,
    note: item.note,
    /** F39: who in the group order it is for. */
    forName: item.forName,
    minAge: item.minAge,
    allergens: item.allergens,
  })),
  changes: changes.map(changeView),
  itemsSubtotalOre: order.itemsSubtotalOre,
  deliveryFeeOre: order.deliveryFeeOre,
  serviceFeeOre: order.serviceFeeOre,
  discountOre: order.discountOre,
  /** F27: the coupon code used (as it was when ordered). */
  coupon: order.couponSnapshot ? { code: order.couponSnapshot.code } : null,
  totalOre: order.totalOre,
  vatBreakdown: order.vatBreakdown,
  etaMin: order.etaMin,
  etaMax: order.etaMax,
  acceptedAt: iso(order.acceptedAt),
  estimatedReadyAt: iso(order.estimatedReadyAt),
  estimatedDeliveryAt: iso(order.estimatedDeliveryAt),
  readyAt: iso(order.readyAt),
  completedAt: iso(order.completedAt),
  /** Why it was rejected or cancelled (a code; staff notes are never shown). */
  cancelReason: order.cancelReason,
  payment: payment
    ? {
        method: payment.method,
        status: payment.status,
        amountDueOre: payment.amountDueOre,
        amountPaidOre: payment.amountPaidOre,
      }
    : null,
  createdAt: order.createdAt.toISOString(),
});

/**
 * What the customer (or guest) sees. The delivery PIN (F33) is theirs alone: staff and drivers
 * get `orderView` without it.
 */
export const customerOrderView = (o: DetailOrder) => ({
  ...orderView(o),
  deliveryPin: o.order.closedAt ? null : o.order.deliveryPin,
  /** F38: messages from the restaurant that are not read yet. */
  unreadMessages: o.unread.restaurant,
});

export const checkoutView = (d: CheckoutDetail) => ({
  id: d.checkout.id,
  createdAt: d.checkout.createdAt.toISOString(),
  contact: d.checkout.contact,
  totalOre: d.checkout.totalOre,
  orders: d.orders.map(customerOrderView),
});

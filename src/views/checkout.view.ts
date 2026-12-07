import type { OrderComboSnapshot } from '../config/combos.js';
import { comboLineView } from './cart.view.js';
import type {
  CheckoutDetail,
  CheckoutIssue,
  CheckoutQuote,
  QuotedGroup,
} from '../services/checkout.service.js';
import { INFORMATIONAL_ISSUES, type IssueCode } from '../services/pricing.service.js';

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
      unitPriceOre: l.unitPriceOre,
      lineTotalOre: l.lineTotalOre,
    })),
    itemsSubtotalOre: p?.subtotalOre ?? 0,
    deliveryFeeOre: p?.deliveryFeeOre ?? 0,
    serviceFeeOre: 0,
    discountOre: g.discountOre,
    totalOre: g.totalOre,
    vatBreakdown: g.vat,
    /** F27: the code that applies, or why it does not (the group is then not orderable). */
    coupon: g.coupon ? { code: g.coupon.coupon.code, discountOre: g.coupon.discountOre } : null,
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

export const orderView = ({ order, slug, payment, items }: DetailOrder) => ({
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
    vatRateBp: item.vatRateBp,
    note: item.note,
    allergens: item.allergens,
  })),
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

export const checkoutView = (d: CheckoutDetail) => ({
  id: d.checkout.id,
  createdAt: d.checkout.createdAt.toISOString(),
  contact: d.checkout.contact,
  totalOre: d.checkout.totalOre,
  orders: d.orders.map(orderView),
});

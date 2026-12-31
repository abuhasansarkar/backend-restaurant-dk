import type { CartView } from '../services/cart.service.js';
import type { CartIssue, PricedGroup, PricedLine } from '../services/pricing.service.js';
import {
  INFORMATIONAL_ISSUES,
  lineMinAge,
  type LineSelection,
} from '../services/pricing.service.js';
import { imageOf, type PublicUrl } from './media.view.js';

const iso = (d: Date | null | undefined) => d?.toISOString() ?? null;

const issueView = (i: CartIssue) => ({
  code: i.code,
  blocking: !INFORMATIONAL_ISSUES.has(i.code),
  ...(i.lineId ? { lineId: i.lineId } : {}),
  ...(i.reason ? { reason: i.reason } : {}),
  ...(i.groupId ? { groupId: i.groupId } : {}),
  ...(i.missingOre !== undefined ? { missingOre: i.missingOre } : {}),
  ...(i.nextOpenAt !== undefined ? { nextOpenAt: iso(i.nextOpenAt) } : {}),
  ...(i.previousUnitPriceOre !== undefined
    ? { previousUnitPriceOre: i.previousUnitPriceOre, unitPriceOre: i.unitPriceOre }
    : {}),
  ...(i.offer ? { offer: i.offer } : {}),
});

/** F42: the offer behind a line's price. The before price is null when none may be shown. */
export const lineOfferView = (s: LineSelection | null) =>
  s?.offer
    ? {
        nameDa: s.offer.nameDa,
        nameEn: s.offer.nameEn,
        beforeUnitPriceOre: s.offer.beforeUnitPriceOre,
        endsAt: iso(s.offerEndsAt),
      }
    : null;

/**
 * F28: a combo line's parts. Priced lines name each part; a line that cannot be ordered shows
 * the stored picks (names null).
 */
export const comboLineView = (l: PricedLine) => {
  if (!l.line.comboId) return null;
  const components = l.comboSelection
    ? l.comboSelection.components.map((c) => ({
        slotId: c.slot.id,
        slotNameDa: c.slot.nameDa,
        slotNameEn: c.slot.nameEn,
        choiceId: c.choice.id,
        itemId: c.item.id,
        nameDa: c.item.nameDa,
        nameEn: c.item.nameEn,
        variant: c.variant
          ? { id: c.variant.id, nameDa: c.variant.nameDa, nameEn: c.variant.nameEn }
          : null,
        qty: c.qty,
        supplementOre: c.choice.supplementOre,
      }))
    : (l.line.comboChoices ?? []).map((p) => ({
        slotId: p.slotId,
        slotNameDa: null,
        slotNameEn: null,
        choiceId: p.choiceId,
        itemId: null,
        nameDa: null,
        nameEn: null,
        variant: null,
        qty: p.qty,
        supplementOre: null,
      }));
  return { id: l.line.comboId, priceOre: l.combo?.priceOre ?? null, components };
};

const participantName = (l: PricedLine, view: CartView) =>
  l.line.participantId
    ? (view.groupOrders.flatMap((g) => g.participants).find((p) => p.id === l.line.participantId)
        ?.name ?? null)
    : null;

const lineView = (l: PricedLine, view: CartView, url: PublicUrl) => ({
  id: l.line.id,
  itemId: l.line.itemId,
  /** F28: set on combo lines (then `itemId` is null). */
  comboId: l.line.comboId,
  nameDa: l.item?.nameDa ?? l.combo?.nameDa ?? null,
  nameEn: l.item?.nameEn ?? l.combo?.nameEn ?? null,
  image: imageOf(
    l.line.itemId
      ? view.itemImages.get(l.line.itemId)
      : l.line.comboId
        ? view.comboImages.get(l.line.comboId)
        : undefined,
    url,
  ),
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
  optionIds: l.line.optionIds,
  combo: comboLineView(l),
  qty: l.line.qty,
  note: l.line.note,
  /** F39: the person in a group order it is for; null = the cart's owner. */
  forName: participantName(l, view),
  minAge: lineMinAge(l),
  available: l.available,
  unitPriceOre: l.unitPriceOre,
  lineTotalOre: l.lineTotalOre,
  offer: lineOfferView(l.selection),
});

const groupView = (g: PricedGroup, view: CartView, url: PublicUrl) => ({
  restaurant: {
    id: g.restaurantId,
    slug: g.restaurant?.slug ?? null,
    name: g.restaurant?.name ?? null,
    logo: imageOf(view.logos.get(g.restaurantId), url),
  },
  fulfilment: g.prefs.fulfilment,
  scheduledFor: iso(g.prefs.scheduledFor),
  note: g.prefs.note,
  lines: g.lines.map((l) => lineView(l, view, url)),
  subtotalOre: g.subtotalOre,
  deliveryFeeOre: g.deliveryFeeOre,
  totalOre: g.totalOre,
  minOrderOre: g.minOrderOre,
  etaMin: g.etaMin,
  etaMax: g.etaMax,
  issues: g.issues.map(issueView),
  orderable: g.orderable,
});

export const cartView = (view: CartView, url: PublicUrl) => ({
  address: view.cart?.address
    ? {
        ...view.cart.address,
        location: view.cart.addressPoint,
        savedAddressId: view.cart.addressId,
      }
    : null,
  groups: view.quote.groups.map((g) => groupView(g, view, url)),
  /** F39: running group orders; `token` is the link others join with. */
  groupOrders: view.groupOrders.map(({ group, participants }) => ({
    restaurantId: group.restaurantId,
    token: group.token,
    hostName: group.hostName,
    status: group.status,
    participants: participants.map((p) => ({ id: p.id, name: p.name })),
  })),
  subtotalOre: view.quote.subtotalOre,
  deliveryFeeOre: view.quote.deliveryFeeOre,
  totalOre: view.quote.totalOre,
  orderable: view.quote.orderable,
  expiresAt: iso(view.cart?.expiresAt),
});

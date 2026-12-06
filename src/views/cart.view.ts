import type { CartView } from '../services/cart.service.js';
import type { CartIssue, PricedGroup, PricedLine } from '../services/pricing.service.js';
import { INFORMATIONAL_ISSUES } from '../services/pricing.service.js';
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
});

const lineView = (l: PricedLine) => ({
  id: l.line.id,
  itemId: l.line.itemId,
  nameDa: l.item?.nameDa ?? null,
  nameEn: l.item?.nameEn ?? null,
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
  qty: l.line.qty,
  note: l.line.note,
  available: l.available,
  unitPriceOre: l.unitPriceOre,
  lineTotalOre: l.lineTotalOre,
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
  lines: g.lines.map(lineView),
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
  subtotalOre: view.quote.subtotalOre,
  deliveryFeeOre: view.quote.deliveryFeeOre,
  totalOre: view.quote.totalOre,
  orderable: view.quote.orderable,
  expiresAt: iso(view.cart?.expiresAt),
});

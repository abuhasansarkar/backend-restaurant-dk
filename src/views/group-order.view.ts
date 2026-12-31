import type { SharedGroup } from '../services/group-order.service.js';
import { comboLineView, lineOfferView } from './cart.view.js';

/** F39: what everyone with the link sees. Never the host's address, phone, fees or notes. */
export const sharedGroupView = (s: SharedGroup) => {
  const lines = s.priced?.lines ?? [];
  return {
    restaurant: s.restaurant,
    hostName: s.group.hostName,
    status: s.group.status,
    me: s.me ? { id: s.me.id, name: s.me.name } : null,
    participants: s.participants.map((p) => ({ id: p.id, name: p.name })),
    lines: lines.map((l) => ({
      id: l.line.id,
      /** null: the host. */
      participantId: l.line.participantId ?? null,
      itemId: l.line.itemId,
      comboId: l.line.comboId,
      nameDa: l.item?.nameDa ?? l.combo?.nameDa ?? null,
      nameEn: l.item?.nameEn ?? l.combo?.nameEn ?? null,
      variant: l.selection?.variant
        ? { nameDa: l.selection.variant.nameDa, nameEn: l.selection.variant.nameEn }
        : null,
      options: (l.selection?.options ?? []).map((o) => ({ nameDa: o.nameDa, nameEn: o.nameEn })),
      combo: comboLineView(l),
      qty: l.line.qty,
      // Notes are personal: only your own.
      note: s.me && l.line.participantId === s.me.id ? l.line.note : null,
      available: l.available,
      unitPriceOre: l.unitPriceOre,
      lineTotalOre: l.lineTotalOre,
      offer: lineOfferView(l.selection),
    })),
    subtotalOre: s.priced?.subtotalOre ?? 0,
  };
};

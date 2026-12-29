import type { ComboDetail } from '../services/combo.service.js';
import { imageOf, type PublicUrl } from './media.view.js';

/** A combo for the merchant: every slot and choice, with the items' names and state. */
export const comboView = (d: ComboDetail, url: PublicUrl) => ({
  id: d.combo.id,
  categoryId: d.combo.categoryId,
  nameDa: d.combo.nameDa,
  nameEn: d.combo.nameEn,
  descriptionDa: d.combo.descriptionDa,
  descriptionEn: d.combo.descriptionEn,
  priceOre: d.combo.priceOre,
  isAvailable: d.combo.isAvailable,
  sort: d.combo.sort,
  version: d.combo.version,
  image: imageOf(d.image, url),
  slots: d.slots.map(({ slot, choices }) => ({
    id: slot.id,
    nameDa: slot.nameDa,
    nameEn: slot.nameEn,
    minSelect: slot.minSelect,
    maxSelect: slot.maxSelect,
    allowRepeat: slot.allowRepeat,
    choices: choices.map(({ choice, item, variant }) => ({
      id: choice.id,
      itemId: choice.itemId,
      variantId: choice.variantId,
      supplementOre: choice.supplementOre,
      /** Names for the editor; `deleted` / `declared: false` keep the choice off the public menu. */
      item,
      variant,
    })),
  })),
  createdAt: d.combo.createdAt.toISOString(),
  updatedAt: d.combo.updatedAt.toISOString(),
});

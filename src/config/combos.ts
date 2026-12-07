/**
 * Combo / meal deals (F28). A fixed price for a bundle whose parts the customer picks from slots
 * ("2 pizzas + 1 drink"). v1: parts are plain menu items (optionally one variant), no modifiers,
 * no combos inside combos.
 */

export const MAX_COMBOS_PER_RESTAURANT = 100;
export const COMBO_SLOTS = { min: 1, max: 6 } as const;
export const COMBO_CHOICES_PER_SLOT = { min: 1, max: 50 } as const;
/** min_select / max_select of a slot: 1 ≤ min ≤ max ≤ 5. */
export const COMBO_SLOT_SELECT_MAX = 5;

/** Merchant-facing error codes. */
export const COMBO_ERRORS = {
  invalid: 'COMBO_INVALID',
  limit: 'COMBO_LIMIT',
} as const;

/** Why a combo line cannot be ordered as chosen (cart issue reason, `MODIFIER_INVALID`). */
export const COMBO_CHOICE_REASONS = [
  'SLOT_MIN',
  'SLOT_MAX',
  'CHOICE_REMOVED',
  'REPEAT_NOT_ALLOWED',
] as const;

/** What a cart line stores: the picked choice and how many of it, per slot. */
export interface ComboChoicePick {
  slotId: string;
  choiceId: string;
  qty: number;
}

/** One chosen part of a combo, as the order keeps it (later menu edits never change it). */
export interface OrderComboComponent {
  slotId: string;
  slotNameDa: string;
  slotNameEn: string | null;
  choiceId: string;
  itemId: string;
  nameDa: string;
  nameEn: string | null;
  variant: { id: string; nameDa: string; nameEn: string | null } | null;
  qty: number;
  supplementOre: number;
  vatRateBp: number;
}

export interface OrderComboSnapshot {
  comboId: string;
  priceOre: number;
  components: OrderComboComponent[];
  /** The line's gross split across VAT rates (D18 largest remainder; ⚖️ accountant). */
  vat: { rateBp: number; grossOre: number }[];
}

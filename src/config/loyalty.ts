/** A restaurant's stamp card (F40). The restaurant pays for the rewards, like its coupons (F27). */

export const LOYALTY_ORDERS = { min: 2, max: 50 } as const;
export const LOYALTY_VALID_DAYS = { min: 7, max: 365, default: 90 } as const;
/** Reward codes look like KORT-7F3K9QPA; customers pick them from a list, they need not type them. */
export const LOYALTY_CODE_PREFIX = 'KORT-';

export const LOYALTY_EVENTS = { rewardEarned: 'loyalty.reward_earned' } as const;

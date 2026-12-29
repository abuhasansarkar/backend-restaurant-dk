/** Staff management (F15). */

/** Invite links work for 72 hours; a resend starts the 72 hours again (F15 §3). */
export const INVITE_TTL_HOURS = 72;
/** Invites (new and resent) per merchant per hour (F15 §8). */
export const INVITE_RATE_LIMIT = { points: 20, durationSeconds: 3600 } as const;
/** Kitchen device pairing codes: 8 characters, valid for 10 minutes. */
export const PAIRING_CODE_LENGTH = 8;
export const PAIRING_CODE_TTL_MINUTES = 10;
/** No 0/O, 1/I/L: read off one screen and typed on another. */
export const PAIRING_CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
/** Device sessions slide: 90 days after the last refresh (F15 §3). */
export const DEVICE_SESSION_TTL_MS = 90 * 24 * 3600 * 1000;
/** Pairing attempts per IP per 15 minutes. */
export const PAIRING_RATE_LIMIT = { points: 10, durationSeconds: 900 } as const;

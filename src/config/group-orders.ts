/** Group orders (F39): others add food to the host's cart with a link. */

export const GROUP_MAX_PARTICIPANTS = 30;
export const GROUP_NAME_MAX = 40;
/** Joining per IP address: an office shares one, so this is generous. */
export const GROUP_JOIN_RATE_LIMIT = { points: 60, durationSeconds: 600 } as const;
/** The header that carries a participant's own key. */
export const GROUP_KEY_HEADER = 'x-group-key';

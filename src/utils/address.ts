/** Address text helpers (F09). */

/** Autocomplete input: Unicode-normalised, no control or markup characters, single spaces. */
export function sanitizeAddressQuery(q: string): string {
  return q
    .normalize('NFC')
    .replace(/[\p{Cc}\p{Cf}<>{}[\]"\\;|`$^*=]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * "2200", "2200 København N" or the start of it: the customer looks for a postcode, not a street.
 * `city` is what was typed after the digits (may be empty).
 */
export function postcodeQuery(q: string): { code: string; city: string } | null {
  const m = /^(\d{4})(?:[\s,]+(\D*))?$/.exec(q.trim());
  return m ? { code: m[1]!, city: (m[2] ?? '').trim() } : null;
}

const FLOOR_WORDS: Record<string, string> = { stuen: 'st', kælder: 'kl', kaelder: 'kl' };
const DOOR_WORDS: Record<string, string> = {
  'til venstre': 'tv',
  'til højre': 'th',
  'til hoejre': 'th',
  midtfor: 'mf',
};

/**
 * Floor (etage) as the address register writes it: "st", "kl", "1"–"99" or "k1"–"k9" (basement
 * levels). Accepts common spellings ("2.", "St.", "stuen"). null = not a valid floor.
 */
export function normalizeFloor(input: string): string | null {
  const v = input.trim().toLowerCase().replace(/\.$/, '');
  const floor = FLOOR_WORDS[v] ?? v;
  return /^(st|kl|[1-9]\d?|k[1-9])$/.test(floor) ? floor : null;
}

/** Door (dør): "tv", "th", "mf" or up to 4 letters/digits (e.g. "3", "12b"). null = invalid. */
export function normalizeDoor(input: string): string | null {
  const v = input.trim().toLowerCase().replace(/\.$/, '').replace(/\s+/g, ' ');
  const door = DOOR_WORDS[v] ?? v;
  return /^[a-zæøå0-9-]{1,4}$/.test(door) ? door : null;
}

const floorText = (floor: string) =>
  /^\d+$/.test(floor) || floor === 'st' || floor === 'kl' ? `${floor}.` : floor;

/** "Søndergade 1, 2. tv, 8000 Aarhus C" (the register's own notation). */
export function formatDanishAddress(a: {
  street: string;
  houseNo: string;
  floor?: string | null;
  door?: string | null;
  postcode: string;
  city: string;
}): string {
  const unit = [a.floor ? floorText(a.floor) : null, a.door].filter(Boolean).join(' ');
  return `${a.street} ${a.houseNo}${unit ? `, ${unit}` : ''}, ${a.postcode} ${a.city}`;
}

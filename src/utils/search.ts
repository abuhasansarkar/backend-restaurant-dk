/** `%q%` for ILIKE, with the wildcards in q taken literally. */
export function likePattern(q: string) {
  return `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/** A Danish phone in any common spelling → E.164; null if q is not a phone number. */
export function phoneOf(q: string): string | null {
  const s = q.replace(/[\s\-().]/g, '');
  if (/^\d{8}$/.test(s)) return `+45${s}`;
  if (/^0045\d{8}$/.test(s)) return `+${s.slice(2)}`;
  if (/^45\d{8}$/.test(s)) return `+${s}`;
  if (/^\+\d{8,15}$/.test(s)) return s;
  return null;
}

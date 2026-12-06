/**
 * Order-number prefix from the restaurant name: the first letter of up to three words, A–Z only
 * (æ/å → A, ø → O; other accents dropped). "Demo Pizzeria" → "DP"; fallback "R".
 */
export function orderPrefix(name: string): string {
  const letters = name
    .replace(/['’]/g, '')
    .replace(/[æÆåÅ]/g, 'A')
    .replace(/[øØ]/g, 'O')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .map((w) => w.match(/[A-Z]/)?.[0])
    .filter((c): c is string => !!c)
    .slice(0, 3)
    .join('');
  return letters || 'R';
}

export const formatOrderNumber = (prefix: string, n: number) => `${prefix}-${n}`;

/** Stable JSON (sorted keys) for hashing request bodies. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}

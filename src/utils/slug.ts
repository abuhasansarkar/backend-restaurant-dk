const DANISH: Record<string, string> = {
  æ: 'ae',
  ø: 'oe',
  å: 'aa',
  é: 'e',
  ü: 'u',
  ö: 'oe',
  ä: 'ae',
};

/** "Pizzeria Ålborg & Søn" → "pizzeria-aalborg-soen". */
export function slugify(input: string): string {
  const slug = input
    .toLowerCase()
    .replace(/[æøåéüöä]/g, (ch) => DANISH[ch] ?? ch)
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/g, '');
  return slug || 'restaurant';
}

/**
 * Minimal RFC 4180 CSV parser: quoted fields, escaped quotes (""), commas/newlines inside quotes,
 * CRLF or LF line endings, optional UTF-8 BOM. Also accepts ";" as separator (Danish Excel).
 */
export function parseCsv(text: string): string[][] {
  const input = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const firstLine = input.slice(0, input.search(/\r?\n|$/));
  const sep =
    (firstLine.match(/;/g)?.length ?? 0) > (firstLine.match(/,/g)?.length ?? 0) ? ';' : ',';

  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quoted) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"' && field === '') {
      quoted = true;
    } else if (ch === sep) {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && input[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  // Drop fully empty lines.
  return rows.filter((r) => r.some((cell) => cell.trim() !== ''));
}

// ---------- writing (F17 export) ----------

/**
 * CSV for Danish spreadsheets (Excel/Numbers with a Danish locale): `;` between fields, decimal
 * comma, CRLF line ends and a UTF-8 BOM so æ/ø/å open correctly.
 */
export type CsvCell = string | number | null | undefined;

export const CSV_BOM = String.fromCharCode(0xfeff);

export function csvCell(value: CsvCell, sep = ';'): string {
  if (value === null || value === undefined) return '';
  const s = String(value);
  // Quote fields with the separator, quotes or line breaks; neutralise formula injection.
  const safe = /^[=+\-@\t\r]/.test(s) && Number.isNaN(Number(s.replace(',', '.'))) ? `'${s}` : s;
  return new RegExp(`[${sep}"\r\n]`).test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export function toCsv(rows: readonly (readonly CsvCell[])[], sep = ';'): string {
  return CSV_BOM + rows.map((r) => r.map((c) => csvCell(c, sep)).join(sep)).join('\r\n') + '\r\n';
}

/** 24550 → "245,50"; −1000 → "-10,00" (no thousands separator, so spreadsheets read a number). */
export function oreToKrCell(ore: number | null | undefined): string {
  if (ore === null || ore === undefined) return '';
  const sign = ore < 0 ? '-' : '';
  const abs = Math.abs(ore);
  return `${sign}${Math.floor(abs / 100)},${String(abs % 100).padStart(2, '0')}`;
}

/** One CSV line with its CRLF, for streaming (write CSV_BOM first). */
export function csvLine(row: readonly CsvCell[], sep = ';'): string {
  return row.map((c) => csvCell(c, sep)).join(sep) + '\r\n';
}

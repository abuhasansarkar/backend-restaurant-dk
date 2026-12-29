/*
 * A minimal PDF 1.4 writer for simple text documents (F20 statements): A4 pages, the standard
 * Helvetica and Courier fonts (no embedding), WinAnsi encoding so æ, ø, å and other Latin-1
 * letters print. Characters outside Latin-1 become "?". No dependency, no images.
 */

export type PdfFont = 'regular' | 'bold' | 'mono';

export interface PdfText {
  /** Points from the left edge. */
  x: number;
  /** Points from the top edge. */
  y: number;
  text: string;
  size?: number;
  font?: PdfFont;
  /** Right-aligned at x (only exact for the monospaced font; approximate otherwise). */
  align?: 'left' | 'right';
}

export interface PdfLine {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface PdfPage {
  texts: PdfText[];
  lines?: PdfLine[];
}

export const A4 = { width: 595.28, height: 841.89 } as const;

const FONT_KEYS: Record<PdfFont, string> = { regular: 'F1', bold: 'F2', mono: 'F3' };
const FONT_NAMES: Record<PdfFont, string> = {
  regular: 'Helvetica',
  bold: 'Helvetica-Bold',
  mono: 'Courier',
};
/** Average glyph width as a share of the size (Courier is exactly 0.6). */
const WIDTH: Record<PdfFont, number> = { regular: 0.5, bold: 0.55, mono: 0.6 };

/** Latin-1 bytes of a string, PDF-escaped for a literal string. */
function literal(text: string): Buffer {
  const bytes: number[] = [];
  for (const ch of text) {
    const code = ch.codePointAt(0)!;
    const b = code === 0x20ac ? 0x80 : code <= 0xff ? code : 0x3f; // € has a WinAnsi slot
    if (b === 0x28 || b === 0x29 || b === 0x5c) bytes.push(0x5c);
    if (b < 0x20) continue;
    bytes.push(b);
  }
  return Buffer.from(bytes);
}

export function textWidth(text: string, size: number, font: PdfFont = 'regular') {
  return [...text].length * size * WIDTH[font];
}

const num = (v: number) => (Math.round(v * 100) / 100).toString();

function pageContent(page: PdfPage): Buffer {
  const parts: Buffer[] = [];
  for (const l of page.lines ?? []) {
    parts.push(
      Buffer.from(
        `0.5 w ${num(l.x1)} ${num(A4.height - l.y1)} m ${num(l.x2)} ${num(A4.height - l.y2)} l S\n`,
      ),
    );
  }
  for (const t of page.texts) {
    const size = t.size ?? 10;
    const font = t.font ?? 'regular';
    const x = t.align === 'right' ? t.x - textWidth(t.text, size, font) : t.x;
    parts.push(
      Buffer.from(`BT /${FONT_KEYS[font]} ${num(size)} Tf ${num(x)} ${num(A4.height - t.y)} Td (`),
      literal(t.text),
      Buffer.from(') Tj ET\n'),
    );
  }
  return Buffer.concat(parts);
}

/** The PDF file of the pages, with document info. */
export function renderPdf(
  pages: PdfPage[],
  info: { title?: string; producer?: string } = {},
): Buffer {
  const objects: Buffer[] = [];
  const add = (body: Buffer | string) => {
    objects.push(typeof body === 'string' ? Buffer.from(body) : body);
    return objects.length;
  };

  const catalogId = add(''); // filled in below
  const pagesId = add('');
  const fontIds = (Object.keys(FONT_KEYS) as PdfFont[]).map((f) =>
    add(`<< /Type /Font /Subtype /Type1 /BaseFont /${FONT_NAMES[f]} /Encoding /WinAnsiEncoding >>`),
  );
  const fontDict = (Object.keys(FONT_KEYS) as PdfFont[])
    .map((f, i) => `/${FONT_KEYS[f]} ${fontIds[i]} 0 R`)
    .join(' ');
  const pageIds: number[] = [];
  for (const page of pages.length ? pages : [{ texts: [] }]) {
    const content = pageContent(page);
    const contentId = add(
      Buffer.concat([
        Buffer.from(`<< /Length ${content.length} >>\nstream\n`),
        content,
        Buffer.from('\nendstream'),
      ]),
    );
    pageIds.push(
      add(
        `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${A4.width} ${A4.height}] ` +
          `/Resources << /Font << ${fontDict} >> >> /Contents ${contentId} 0 R >>`,
      ),
    );
  }
  objects[catalogId - 1] = Buffer.from(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`);
  objects[pagesId - 1] = Buffer.from(
    `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`,
  );
  const infoParts = [
    info.title
      ? Buffer.concat([Buffer.from('/Title ('), literal(info.title), Buffer.from(')')])
      : null,
    Buffer.concat([
      Buffer.from('/Producer ('),
      literal(info.producer ?? 'pdf.ts'),
      Buffer.from(')'),
    ]),
  ].filter((b) => b !== null);
  const infoId = add(Buffer.concat([Buffer.from('<< '), ...infoParts, Buffer.from(' >>')]));

  const chunks: Buffer[] = [Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  let offset = chunks[0]!.length;
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(offset);
    const chunk = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`), body, Buffer.from('\nendobj\n')]);
    chunks.push(chunk);
    offset += chunk.length;
  });
  const xref =
    `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` +
    offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('') +
    `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R /Info ${infoId} 0 R >>\n` +
    `startxref\n${offset}\n%%EOF\n`;
  chunks.push(Buffer.from(xref));
  return Buffer.concat(chunks);
}

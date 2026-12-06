import { and, eq, inArray, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { Db } from '../config/db.js';
import { POS_PROVIDERS, SOLD_TERMINALS_MAX_ROWS, type PosProvider } from '../config/onboarding.js';
import { soldTerminals } from '../models/onboarding.js';
import { parseCsv } from '../utils/csv.js';
import { normalizeCvr } from '../utils/cvr.js';
import { AppError } from '../utils/errors.js';
import { recordAudit, type AuditContext } from './audit.service.js';

/** CSV columns (header row required). provider/sold_to_cvr/sold_at are optional. */
export const SOLD_TERMINAL_COLUMNS = [
  'serial_no',
  'invoice_no',
  'sold_to_cvr',
  'sold_at',
  'provider',
];

interface ParsedRow {
  line: number;
  provider: PosProvider;
  serialNo: string;
  invoiceNo: string;
  soldToCvr: string | null;
  soldAt: string | null;
}

type Change = 'created' | 'updated' | 'unchanged';

const SAMPLE = 100;

/**
 * Imports the list of terminals we sold (F05 §2). Idempotent per (provider, serial): re-importing
 * the same file changes nothing. `dryRun` returns the diff without writing. A file with any row
 * error is refused as a whole, so a partial import never happens.
 */
export async function importSoldTerminals(
  db: Db,
  csv: string,
  { dryRun, ctx }: { dryRun: boolean; ctx: AuditContext },
) {
  const table = parseCsv(csv);
  const [header, ...body] = table;
  if (!header) throw new AppError('CSV_EMPTY', 400, 'The file is empty');
  const columns = header.map((h) => h.trim().toLowerCase());
  for (const required of ['serial_no', 'invoice_no']) {
    if (!columns.includes(required)) {
      throw new AppError('CSV_MISSING_COLUMN', 400, `Missing column: ${required}`, {
        expected: SOLD_TERMINAL_COLUMNS,
      });
    }
  }
  if (body.length > SOLD_TERMINALS_MAX_ROWS) {
    throw new AppError('CSV_TOO_LARGE', 400, `At most ${SOLD_TERMINALS_MAX_ROWS} rows per file`);
  }

  const col = (row: string[], name: string) => {
    const index = columns.indexOf(name);
    return index === -1 ? '' : (row[index] ?? '').trim();
  };

  const errors: { line: number; message: string }[] = [];
  const rows: ParsedRow[] = [];
  const seen = new Map<string, number>();
  body.forEach((row, i) => {
    const line = i + 2; // 1-based, after the header
    const provider = (col(row, 'provider') || 'default') as PosProvider;
    const serialNo = col(row, 'serial_no').toUpperCase().replace(/\s+/g, '');
    const invoiceNo = col(row, 'invoice_no').toUpperCase();
    const rawCvr = col(row, 'sold_to_cvr');
    const soldAt = col(row, 'sold_at');

    if (!(provider in POS_PROVIDERS))
      return errors.push({ line, message: `Unknown provider "${provider}"` });
    if (!POS_PROVIDERS[provider].test(serialNo))
      return errors.push({ line, message: 'Invalid serial_no' });
    if (!invoiceNo) return errors.push({ line, message: 'invoice_no is required' });
    const soldToCvr = rawCvr ? normalizeCvr(rawCvr) : null;
    if (rawCvr && !soldToCvr) return errors.push({ line, message: 'Invalid sold_to_cvr' });
    if (soldAt && (!/^\d{4}-\d{2}-\d{2}$/.test(soldAt) || Number.isNaN(Date.parse(soldAt)))) {
      return errors.push({ line, message: 'sold_at must be YYYY-MM-DD' });
    }
    const key = `${provider}:${serialNo}`;
    const previous = seen.get(key);
    if (previous)
      return errors.push({ line, message: `Duplicate serial (also on line ${previous})` });
    seen.set(key, line);
    rows.push({ line, provider, serialNo, invoiceNo, soldToCvr, soldAt: soldAt || null });
  });

  // Compare with what is stored.
  const existing = new Map<string, typeof soldTerminals.$inferSelect>();
  for (const provider of new Set(rows.map((r) => r.provider))) {
    const serials = rows.filter((r) => r.provider === provider).map((r) => r.serialNo);
    for (let i = 0; i < serials.length; i += 5_000) {
      const found = await db
        .select()
        .from(soldTerminals)
        .where(
          and(
            eq(soldTerminals.provider, provider),
            inArray(soldTerminals.serialNo, serials.slice(i, i + 5_000)),
          ),
        );
      for (const f of found) existing.set(`${f.provider}:${f.serialNo}`, f);
    }
  }

  const changes = rows.map((r) => {
    const current = existing.get(`${r.provider}:${r.serialNo}`);
    let change: Change = 'created';
    if (current) {
      const same =
        current.invoiceNo === r.invoiceNo &&
        (current.soldToCvr ?? null) === r.soldToCvr &&
        (current.soldAt ?? null) === r.soldAt;
      change = same ? 'unchanged' : 'updated';
    }
    return { row: r, change, current };
  });

  const totals = {
    rows: body.length,
    created: changes.filter((c) => c.change === 'created').length,
    updated: changes.filter((c) => c.change === 'updated').length,
    unchanged: changes.filter((c) => c.change === 'unchanged').length,
    errors: errors.length,
  };
  const sample = changes
    .filter((c) => c.change !== 'unchanged')
    .slice(0, SAMPLE)
    .map((c) => ({
      line: c.row.line,
      serialNo: c.row.serialNo,
      change: c.change,
      before: c.current
        ? {
            invoiceNo: c.current.invoiceNo,
            soldToCvr: c.current.soldToCvr,
            soldAt: c.current.soldAt,
          }
        : null,
      after: { invoiceNo: c.row.invoiceNo, soldToCvr: c.row.soldToCvr, soldAt: c.row.soldAt },
    }));
  const report = { dryRun, totals, errors: errors.slice(0, SAMPLE), changes: sample };

  if (dryRun) return { ...report, batchId: null };
  if (errors.length > 0) {
    throw new AppError(
      'IMPORT_HAS_ERRORS',
      400,
      'Fix the errors and import again (nothing was saved)',
      {
        totals,
        errors: errors.slice(0, SAMPLE),
      },
    );
  }

  const batchId = uuidv7();
  const toWrite = changes.filter((c) => c.change !== 'unchanged').map((c) => c.row);
  await db.transaction(async (tx) => {
    for (let i = 0; i < toWrite.length; i += 1_000) {
      const chunk = toWrite.slice(i, i + 1_000);
      await tx
        .insert(soldTerminals)
        .values(
          chunk.map((r) => ({
            provider: r.provider,
            serialNo: r.serialNo,
            invoiceNo: r.invoiceNo,
            soldToCvr: r.soldToCvr,
            soldAt: r.soldAt,
            importedBatchId: batchId,
          })),
        )
        .onConflictDoUpdate({
          target: [soldTerminals.provider, soldTerminals.serialNo],
          set: {
            invoiceNo: sqlExcluded('invoice_no'),
            soldToCvr: sqlExcluded('sold_to_cvr'),
            soldAt: sqlExcluded('sold_at'),
            importedBatchId: batchId,
            updatedAt: new Date(),
          },
        });
    }
    await recordAudit(tx, ctx, {
      action: 'sold_terminals.imported',
      entity: 'sold_terminals_import',
      entityId: batchId,
      metadata: totals,
    });
  });
  return { ...report, batchId };
}

function sqlExcluded(column: string) {
  return sql.raw(`excluded.${column}`);
}

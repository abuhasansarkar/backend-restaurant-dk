import { sql, type SQL } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';

/** Opaque keyset cursor over (created_at, id), newest-first or oldest-first lists. */
export interface KeysetPosition {
  createdAt: Date;
  id: string;
}

export function encodeCursor(row: KeysetPosition): string {
  return Buffer.from(`${row.createdAt.toISOString()}|${row.id}`).toString('base64url');
}

export function decodeCursor(cursor: string): KeysetPosition | null {
  const [iso, id] = Buffer.from(cursor, 'base64url').toString().split('|');
  const createdAt = new Date(iso ?? '');
  if (!id || Number.isNaN(createdAt.getTime())) return null;
  return { createdAt, id };
}

/**
 * The rows after a cursor, for a list ordered by (created_at, id) in the given direction.
 *
 * The database keeps microseconds and a cursor only milliseconds, so comparing with the cursor's
 * time would skip or repeat rows of the same millisecond. The exact time is read from the row the
 * cursor names; its own time is used only when that row is gone.
 */
export function afterCursor(
  columns: { createdAt: PgColumn; id: PgColumn },
  position: KeysetPosition,
  direction: 'asc' | 'desc',
): SQL {
  const { createdAt, id } = columns;
  const exact = sql`coalesce((select ${createdAt} from ${id.table} where ${id} = ${position.id}::uuid limit 1), ${position.createdAt.toISOString()}::timestamptz)`;
  return sql`(${createdAt}, ${id}) ${sql.raw(direction === 'desc' ? '<' : '>')} (${exact}, ${position.id}::uuid)`;
}

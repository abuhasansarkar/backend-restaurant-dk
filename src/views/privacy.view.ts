import type { DataExport } from '../models/privacy.js';

const iso = (d: Date | null | undefined) => d?.toISOString() ?? null;

export const dataExportView = (e: DataExport) => ({
  id: e.id,
  status: e.status,
  bytes: e.bytes,
  createdAt: e.createdAt.toISOString(),
  readyAt: iso(e.readyAt),
  expiresAt: iso(e.expiresAt),
  /** Relative download link while the export is ready (needs the same sign-in). */
  downloadUrl: e.status === 'ready' ? `/api/v1/me/exports/${e.id}/download` : null,
});

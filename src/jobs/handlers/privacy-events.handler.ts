import type { Db } from '../../config/db.js';
import { PRIVACY_EVENTS } from '../../config/privacy.js';
import { processExport } from '../../services/privacy.service.js';
import type { DomainEventJob } from '../queues.js';

export interface PrivacyEventDeps {
  db: Db;
  /** AES key for the export file (DATA_ENCRYPTION_KEY). */
  encryptionKey: Buffer;
}

export const PRIVACY_EVENT_TYPES = new Set<string>([PRIVACY_EVENTS.exportRequested]);

/** F22: "download my data" is made here, outside the request. */
export async function handlePrivacyEvent(event: DomainEventJob, deps: PrivacyEventDeps) {
  const exportId = event.payload.exportId;
  if (event.eventType === PRIVACY_EVENTS.exportRequested && typeof exportId === 'string') {
    await processExport(deps.db, deps.encryptionKey, exportId);
  }
}

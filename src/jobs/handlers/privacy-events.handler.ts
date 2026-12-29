import type { Db } from '../../config/db.js';
import { logger } from '../../config/logger.js';
import { PRIVACY_EVENTS } from '../../config/privacy.js';
import type { AppleProvider, AppleRefreshToken } from '../../integrations/oauth/apple-provider.js';
import { processExport } from '../../services/privacy.service.js';
import { decrypt } from '../../utils/crypto.js';
import type { DomainEventJob } from '../queues.js';

export interface PrivacyEventDeps {
  db: Db;
  /** AES key for the export file (DATA_ENCRYPTION_KEY). */
  encryptionKey: Buffer;
  /** F36; missing = Sign in with Apple is off. */
  apple?: AppleProvider;
}

export const PRIVACY_EVENT_TYPES = new Set<string>([
  PRIVACY_EVENTS.exportRequested,
  PRIVACY_EVENTS.appleRevoke,
]);

/** F22: "download my data" is made here, outside the request. */
export async function handlePrivacyEvent(event: DomainEventJob, deps: PrivacyEventDeps) {
  const { exportId, tokenEnc } = event.payload;
  if (event.eventType === PRIVACY_EVENTS.exportRequested && typeof exportId === 'string') {
    await processExport(deps.db, deps.encryptionKey, exportId);
  }
  if (event.eventType === PRIVACY_EVENTS.appleRevoke && typeof tokenEnc === 'string') {
    if (!deps.apple) {
      logger.warn('Apple token not revoked: Sign in with Apple is not configured');
      return;
    }
    // Throws when Apple is unreachable: the job is retried.
    await deps.apple.revoke(JSON.parse(decrypt(deps.encryptionKey, tokenEnc)) as AppleRefreshToken);
  }
}

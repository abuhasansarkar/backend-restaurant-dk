import { MEDIA_EVENTS } from '../../services/media.service.js';
import type { DomainEventJob } from '../queues.js';

export interface MediaEventDeps {
  /** Adds an image-processing job (jobId = media id, so a re-delivered event is deduplicated). */
  enqueueImageProcessing: (mediaId: string) => Promise<void>;
}

export const MEDIA_EVENT_TYPES = new Set<string>(Object.values(MEDIA_EVENTS));

export async function handleMediaEvent(event: DomainEventJob, deps: MediaEventDeps) {
  if (event.eventType !== MEDIA_EVENTS.uploaded) return;
  const mediaId = event.payload.mediaId;
  if (typeof mediaId === 'string') await deps.enqueueImageProcessing(mediaId);
}

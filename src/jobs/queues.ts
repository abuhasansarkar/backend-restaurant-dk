import { Queue, type ConnectionOptions } from 'bullmq';
import { SEND_ATTEMPTS, SEND_BACKOFF_MS } from '../config/notifications.js';

/** Queue names in one place. Consumers live in src/jobs/*.job.ts and are started by worker.ts. */
export const QUEUES = {
  domainEvents: 'domain-events',
  imageProcessing: 'image-processing',
  notifications: 'notifications',
} as const;

/** One stored message to send (F18); the job id is `notif-{id}`, so it is queued once. */
export interface NotificationJob {
  notificationId: string;
}

export interface ImageProcessingJob {
  mediaId: string;
}

export interface DomainEventJob {
  outboxId: number;
  aggregate: string;
  aggregateId: string;
  eventType: string;
  payload: Record<string, unknown>;
  occurredAt: string;
}

export function createDomainEventsQueue(connection: ConnectionOptions) {
  return new Queue<DomainEventJob>(QUEUES.domainEvents, {
    connection,
    defaultJobOptions: {
      attempts: 10,
      backoff: { type: 'exponential', delay: 1_000 },
      removeOnComplete: { age: 24 * 3600, count: 10_000 },
      removeOnFail: { age: 7 * 24 * 3600 },
    },
  });
}

/** Heavy CPU work (sharp) in its own queue, so it cannot starve domain events. */
export function createImageProcessingQueue(connection: ConnectionOptions) {
  return new Queue<ImageProcessingJob>(QUEUES.imageProcessing, {
    connection,
    defaultJobOptions: {
      attempts: 5,
      backoff: { type: 'exponential', delay: 2_000 },
      removeOnComplete: { age: 24 * 3600, count: 10_000 },
      removeOnFail: { age: 7 * 24 * 3600 },
    },
  });
}

/** Message sends (F18): 5 attempts with exponential backoff; SMS jobs get a higher priority. */
export function createNotificationsQueue(connection: ConnectionOptions) {
  return new Queue<NotificationJob>(QUEUES.notifications, {
    connection,
    defaultJobOptions: {
      attempts: SEND_ATTEMPTS,
      backoff: { type: 'exponential', delay: SEND_BACKOFF_MS },
      removeOnComplete: { age: 24 * 3600, count: 10_000 },
      removeOnFail: { age: 7 * 24 * 3600 },
    },
  });
}

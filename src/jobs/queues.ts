import { Queue, type ConnectionOptions } from 'bullmq';

/** Queue names in one place. Consumers live in src/jobs/*.job.ts and are started by worker.ts. */
export const QUEUES = {
  domainEvents: 'domain-events',
  imageProcessing: 'image-processing',
} as const;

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

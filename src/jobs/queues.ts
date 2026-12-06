import { Queue, type ConnectionOptions } from 'bullmq';

/** Queue names in one place. Consumers live in src/jobs/*.job.ts and are started by worker.ts. */
export const QUEUES = {
  domainEvents: 'domain-events',
} as const;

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

import type { Db } from '../config/db.js';
import { outbox } from '../models/platform.js';

/** Either the db or an open transaction: events must be written in the business transaction. */
type DbOrTx = Pick<Db, 'insert'>;

export interface DomainEvent {
  aggregate: string;
  aggregateId: string;
  eventType: string;
  payload: Record<string, unknown>;
}

export async function enqueueEvent(tx: DbOrTx, event: DomainEvent): Promise<void> {
  await tx.insert(outbox).values(event);
}

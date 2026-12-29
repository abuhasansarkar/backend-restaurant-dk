import type { Request, RequestHandler, Response } from 'express';
import { auditContextFromRequest } from '../services/audit.service.js';
import type { OutboxAdminService } from '../services/outbox.service.js';
import type { OutboxListQuery } from '../validators/admin.validators.js';
import { outboxEventView } from '../views/outbox.view.js';

/** /admin/outbox (F30 A): stuck and dead events, and the operator's replay. Never cached. */
export function createOutboxController({ outbox }: { outbox: OutboxAdminService }) {
  const send = (res: Response, value: unknown) => {
    res.set('Cache-Control', 'private, no-store');
    res.json(value);
  };
  const id = (req: Request) => (req.valid.params as { id: number }).id;

  return {
    list: (async (req, res) => {
      const page = await outbox.list(req.valid.query as OutboxListQuery);
      send(res, { items: page.items.map(outboxEventView), nextBefore: page.nextBefore });
    }) satisfies RequestHandler,

    replay: (async (req, res) => {
      const { reason } = req.valid.body as { reason: string };
      send(
        res,
        outboxEventView(await outbox.replay(id(req), reason, auditContextFromRequest(req))),
      );
    }) satisfies RequestHandler,
  };
}

export type OutboxController = ReturnType<typeof createOutboxController>;

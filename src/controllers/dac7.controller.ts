import type { RequestHandler } from 'express';
import { auditContextFromRequest } from '../services/audit.service.js';
import { checkDac7Year, type Dac7Service } from '../services/dac7.service.js';
import { STEP_UP_HEADER, type StepUpService } from '../services/step-up.service.js';
import { logger } from '../config/logger.js';
import { CSV_BOM } from '../utils/csv.js';
import type { Dac7ExportQuery } from '../validators/admin.validators.js';
import { dac7Header, dac7Line } from '../views/dac7.view.js';

/**
 * GET /admin/exports/dac7 (F29). Order: the year rule, a fresh TOTP code (step-up), the audit
 * entry, then the CSV streams out batch by batch with backpressure. Never cached.
 */
export function createDac7Controller(deps: { dac7: Dac7Service; stepUp: StepUpService }) {
  return {
    export: (async (req, res) => {
      const query = req.valid.query as Dac7ExportQuery;
      const ctx = auditContextFromRequest(req);
      const input = { year: query.year, override: query.override, reason: query.reason ?? null };
      // Refuse an open year before spending the admin's code.
      checkDac7Year(input.year, input.override);
      await deps.stepUp.verify(req.auth!.userId, req.get(STEP_UP_HEADER), ctx);
      const plan = await deps.dac7.prepare(input, ctx);

      res.set('Cache-Control', 'private, no-store');
      res.set('Content-Disposition', `attachment; filename="dac7-${plan.year}.csv"`);
      res.type('text/csv; charset=utf-8');
      res.write(CSV_BOM + dac7Header(plan));
      let closed = false;
      res.on('close', () => {
        closed = true;
      });
      try {
        for await (const sellers of deps.dac7.sellers(plan)) {
          if (closed) return;
          const ok = res.write(sellers.map(dac7Line).join(''));
          if (!ok) await new Promise((resolve) => res.once('drain', resolve));
        }
        res.end();
      } catch (err) {
        // Headers are out: the only honest signal left is a cut connection.
        logger.error({ err, year: plan.year }, 'DAC7 export failed mid-stream');
        res.destroy(err as Error);
      }
    }) satisfies RequestHandler,
  };
}

export type Dac7Controller = ReturnType<typeof createDac7Controller>;

import type { Request, RequestHandler, Response } from 'express';
import { logger } from '../config/logger.js';
import { merchantTenant, restaurantIdsWith } from '../middlewares/tenant.js';
import type { ReportService } from '../services/report.service.js';
import { CSV_BOM } from '../utils/csv.js';
import type {
  ReportCsvQuery,
  ReportItemsQuery,
  ReportRangeQuery,
  ReportSummaryQuery,
  StatementPdfQuery,
} from '../validators/report.validators.js';
import {
  ordersCsvHeader,
  ordersCsvLine,
  statementListView,
  statementPdf,
  statementView,
} from '../views/report.view.js';

export function createReportController({ reports }: { reports: ReportService }) {
  const p = (req: Request) => req.valid.params as { restaurantId: string; period: string };
  const json = (res: Response, body: unknown) => {
    res.set('Cache-Control', 'private, no-store');
    res.json(body);
  };

  return {
    /** F41: limited to the restaurants whose reports the caller may read. */
    overview: (async (req, res) => {
      json(
        res,
        await reports.overview(
          restaurantIdsWith(merchantTenant(req), 'report.read'),
          req.valid.query as ReportRangeQuery,
        ),
      );
    }) satisfies RequestHandler,

    summary: (async (req, res) => {
      json(res, await reports.summary(p(req).restaurantId, req.valid.query as ReportSummaryQuery));
    }) satisfies RequestHandler,

    items: (async (req, res) => {
      json(res, await reports.items(p(req).restaurantId, req.valid.query as ReportItemsQuery));
    }) satisfies RequestHandler,

    fulfilment: (async (req, res) => {
      json(res, await reports.fulfilment(p(req).restaurantId, req.valid.query as ReportRangeQuery));
    }) satisfies RequestHandler,

    cancellations: (async (req, res) => {
      json(
        res,
        await reports.cancellations(p(req).restaurantId, req.valid.query as ReportRangeQuery),
      );
    }) satisfies RequestHandler,

    drivers: (async (req, res) => {
      json(res, await reports.drivers(p(req).restaurantId, req.valid.query as ReportRangeQuery));
    }) satisfies RequestHandler,

    /** Streamed in pages: the size is checked first (422 above the limit), then rows flow out. */
    ordersCsv: (async (req, res) => {
      const query = req.valid.query as ReportCsvQuery;
      const { restaurantId } = p(req);
      const { from, to, start, end } = await reports.csvCount(restaurantId, query);
      const name = from === to ? `ordrer-${from}.csv` : `ordrer-${from}_${to}.csv`;
      res.set('Cache-Control', 'private, no-store');
      res.set('Content-Disposition', `attachment; filename="${name}"`);
      res.type('text/csv; charset=utf-8');
      res.write(CSV_BOM + ordersCsvHeader(query.lang));
      let closed = false;
      res.on('close', () => {
        closed = true;
      });
      try {
        for await (const page of reports.csvRows(restaurantId, start, end)) {
          if (closed) return;
          const ok = res.write(page.map((r) => ordersCsvLine(r, query.lang)).join(''));
          if (!ok) await new Promise((resolve) => res.once('drain', resolve));
        }
        res.end();
      } catch (err) {
        // Headers are out: the only honest signal left is a cut connection.
        logger.error({ err, restaurantId }, 'Orders CSV export failed mid-stream');
        res.destroy(err as Error);
      }
    }) satisfies RequestHandler,

    statements: (async (req, res) => {
      json(res, statementListView(await reports.statements(p(req).restaurantId)));
    }) satisfies RequestHandler,

    statement: (async (req, res) => {
      json(res, statementView(await reports.statement(p(req).restaurantId, p(req).period)));
    }) satisfies RequestHandler,

    statementPdf: (async (req, res) => {
      const { lang } = req.valid.query as StatementPdfQuery;
      const { restaurantId, period } = p(req);
      const pdf = statementPdf(await reports.statement(restaurantId, period), lang);
      const name = lang === 'da' ? `opgoerelse-${period}.pdf` : `statement-${period}.pdf`;
      res.set('Cache-Control', 'private, no-store');
      res.set('Content-Disposition', `attachment; filename="${name}"`);
      res.type('application/pdf').send(pdf);
    }) satisfies RequestHandler,
  };
}

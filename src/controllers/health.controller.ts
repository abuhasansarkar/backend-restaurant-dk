import type { RequestHandler } from 'express';
import type { HealthService } from '../services/health.service.js';

export function createHealthController(healthService: HealthService) {
  const live: RequestHandler = (_req, res) => {
    res.json({ status: 'ok' });
  };

  const ready: RequestHandler = async (_req, res) => {
    const report = await healthService.readiness();
    res.status(report.status === 'ok' ? 200 : 503).json(report);
  };

  return { live, ready };
}

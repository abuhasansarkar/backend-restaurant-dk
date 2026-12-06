import { Router } from 'express';
import type { AppDeps } from '../app-deps.js';
import { createHealthController } from '../controllers/health.controller.js';
import { createHealthService } from '../services/health.service.js';

export function healthRoutes(deps: AppDeps): Router {
  const controller = createHealthController(createHealthService(deps));
  const router = Router();
  router.get('/health/live', controller.live);
  router.get('/health/ready', controller.ready);
  return router;
}

import cookieParser from 'cookie-parser';
import cors from 'cors';
import express, { type Express } from 'express';
import helmet from 'helmet';
import type { AppDeps } from './app-deps.js';
import { logger } from './config/logger.js';
import { errorHandler, notFoundHandler } from './middlewares/errorHandler.js';
import { httpLogger } from './middlewares/httpLogger.js';
import { requestId } from './middlewares/requestId.js';
import { healthRoutes } from './routes/health.routes.js';
import { apiRoutes } from './routes/index.js';

export function createApp(deps: AppDeps): Express {
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', deps.config.trustProxy);

  app.use(requestId());
  app.use(httpLogger(logger));
  app.use(helmet());
  app.use(
    cors({
      origin: deps.config.corsOrigins,
      credentials: true,
      exposedHeaders: ['x-request-id', 'Retry-After', 'X-Cart-Token'],
    }),
  );
  // F24: vendor webhooks are verified against the exact bytes, so they skip JSON parsing.
  app.use('/api/v1/webhooks', express.raw({ type: () => true, limit: '1mb' }));
  app.use(express.json({ limit: '1mb' }));
  app.use(cookieParser());

  app.use(healthRoutes(deps));
  app.use('/api/v1', apiRoutes(deps));

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

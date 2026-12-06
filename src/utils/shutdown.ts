import { logger } from '../config/logger.js';

const FORCE_EXIT_AFTER_MS = 15_000;

/**
 * Graceful shutdown on SIGTERM/SIGINT: run the cleanup (stop accepting work, finish in-flight work,
 * close pools), then exit. Forces exit if cleanup hangs.
 */
export function onShutdown(cleanup: () => Promise<void>): void {
  let shuttingDown = false;

  const handler = (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down');

    const force = setTimeout(() => {
      logger.error('Graceful shutdown timed out, forcing exit');
      process.exit(1);
    }, FORCE_EXIT_AFTER_MS);
    force.unref();

    cleanup()
      .then(() => {
        logger.info('Shutdown complete');
        process.exit(0);
      })
      .catch((err: unknown) => {
        logger.error({ err }, 'Error during shutdown');
        process.exit(1);
      });
  };

  process.on('SIGTERM', handler);
  process.on('SIGINT', handler);
  process.on('unhandledRejection', (reason) => {
    logger.error({ err: reason }, 'Unhandled promise rejection');
  });
}

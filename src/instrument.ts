import * as Sentry from '@sentry/node';
import { redactQueryParams } from './utils/redact-error.js';

// Must be imported before anything else in the entry points so Sentry can instrument modules.
// No-op when SENTRY_DSN is not set.
if (process.env.SENTRY_DSN) {
  Sentry.init({
    dsn: process.env.SENTRY_DSN,
    environment: process.env.NODE_ENV ?? 'development',
    tracesSampleRate: 0.1,
    // Errors the worker only logs (failed jobs, overdue payments, outbox alerts) become events too.
    integrations: [
      Sentry.pinoIntegration({ error: { levels: ['error', 'fatal'] }, log: { levels: [] } }),
    ],
    beforeSend: (event) => {
      for (const e of event.exception?.values ?? []) {
        if (e.value) e.value = redactQueryParams(e.value);
      }
      return event;
    },
    // GDPR: send no personal data. Query strings can contain coordinates/phone numbers.
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: {
        request: { deny: ['cookie', 'authorization', 'x-csrf-token'] },
        response: false,
      },
      httpBodies: [],
      urlQueryParams: false,
      databaseQueryData: false,
    },
  });
}

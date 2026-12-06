import * as Sentry from '@sentry/node';

// Must be imported before anything else in the entry points so Sentry can instrument modules.
// No-op when SENTRY_DSN is not set.
if (process.env.SENTRY_DSN) {
  Sentry.init({
    dsn: process.env.SENTRY_DSN,
    environment: process.env.NODE_ENV ?? 'development',
    tracesSampleRate: 0.1,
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

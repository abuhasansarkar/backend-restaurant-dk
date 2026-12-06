import { Router } from 'express';
import { DOCS_HTML, buildOpenApiDocument } from '../docs/openapi.js';

/** OpenAPI JSON (for frontend codegen) + docs UI. Mounted only when API_DOCS_ENABLED=true. */
export function docsRoutes(): Router {
  const router = Router();
  router.get('/openapi.json', (_req, res) => {
    res.json(buildOpenApiDocument());
  });
  router.get('/docs', (_req, res) => {
    // The docs page loads Scalar from a CDN, so it needs a relaxed CSP (this route only).
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net; style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net https://fonts.googleapis.com; font-src 'self' data: https://fonts.gstatic.com https://cdn.jsdelivr.net; img-src 'self' data: https:; connect-src 'self'",
    );
    res.type('html').send(DOCS_HTML);
  });
  return router;
}

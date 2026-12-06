import 'express-serve-static-core';
import type { RestaurantTenantContext, TenantContext } from '../middlewares/tenant.js';
import type { AccessClaims, GuestClaims } from '../services/token.service.js';

declare module 'express-serve-static-core' {
  interface Request {
    /** Correlation id, from a valid incoming `x-request-id` header or generated. */
    requestId: string;
    /** Output of the `validate` middleware (parsed, coerced, unknown keys stripped). */
    valid: {
      body?: unknown;
      query?: unknown;
      params?: unknown;
    };
    /** Set by `authenticate` when a valid access token is present. */
    auth?: AccessClaims;
    /** Set by `authenticate` when a valid guest-checkout token is present. */
    guest?: GuestClaims;
    /** Set by `tenantScope` on merchant routes (F03). */
    tenant?: TenantContext | RestaurantTenantContext;
  }
}

import { z } from 'zod';
import { registry, problemResponse } from '../registry.js';
import { SessionSchema } from './auth.docs.js';
import { appleNativeBody, loginBody, otpVerifyBody } from '../../validators/auth.validators.js';
import { deviceInput, exchangeInput } from '../../services/native.service.js';
import { point } from '../../routes/mobile.routes.js';
const json = (schema: z.ZodType) => ({ content: { 'application/json': { schema } } });
const session = registry.register(
  'NativeSession',
  SessionSchema.extend({
    accessToken: z.string(),
    refreshToken: z.string(),
    refreshExpiresAt: z.iso.datetime(),
    expiresIn: z.number(),
  }),
);
const refresh = z.object({ refreshToken: z.string().min(1) });
const errors = {
  400: problemResponse('Invalid input'),
  401: problemResponse('Invalid session'),
  403: problemResponse('Access denied'),
  404: problemResponse('Not available'),
  429: problemResponse('Rate limited'),
};
function route(
  method: 'post' | 'get' | 'put' | 'delete',
  path: string,
  summary: string,
  input?: z.ZodType,
  output?: z.ZodType,
) {
  const variable = path.match(/\{(\w+)\}/)?.[1];
  registry.registerPath({
    method,
    path: '/api/v1' + path,
    summary,
    tags: ['Mobile'],
    request: {
      ...(path.startsWith('/mobile/')
        ? { headers: z.object({ 'x-rdk-client': z.literal('native') }) }
        : {}),
      ...(variable ? { params: z.object({ [variable]: z.uuid() }) } : {}),
      ...(input ? { body: { required: true, ...json(input) } } : {}),
    },
    responses: {
      ...(output
        ? { 200: { description: 'Success', ...json(output) } }
        : { 204: { description: 'Done' } }),
      ...errors,
    },
  });
}
route(
  'post',
  '/mobile/auth/login',
  'Sign in without cookies',
  loginBody,
  z.union([session, z.object({ challenge: z.literal('totp'), challengeToken: z.string() })]),
);
route('post', '/mobile/auth/refresh', 'Rotate refresh token', refresh, session);
route('post', '/mobile/auth/logout', 'Revoke device session', refresh);
route(
  'post',
  '/mobile/auth/otp/verify',
  'Verify phone or issue guest token',
  otpVerifyBody,
  z.union([
    SessionSchema,
    z.object({ guest: z.object({ phone: z.string() }), guestToken: z.string() }),
  ]),
);
route(
  'post',
  '/mobile/auth/google/exchange',
  'Exchange the one-time code of a Google or Apple web sign-in using the device verifier',
  exchangeInput,
  session,
);
route(
  'post',
  '/mobile/auth/apple',
  'Sign in with Apple on the iPhone (identity token from iOS; nonce = raw value, iOS gets its SHA-256 hex)',
  appleNativeBody,
  session,
);
route('put', '/me/native-device', 'Bind Expo token to current device session', deviceInput);
route('delete', '/me/native-device', 'Disable native push for current session');
route(
  'put',
  '/delivery/tasks/{taskId}/location',
  'Update assigned delivery position every 5s or less often',
  point,
);
route(
  'get',
  '/orders/{orderId}/tracking',
  'Customer tracking during active delivery',
  undefined,
  z.object({
    position: point.nullable(),
    lastUpdate: z.iso.datetime().nullable(),
    eta: z.iso.datetime().nullable(),
  }),
);
route(
  'get',
  '/admin/metrics/worker',
  'Background queue heartbeat',
  undefined,
  z.object({
    online: z.boolean(),
    metrics: z
      .object({
        at: z.string(),
        waitingMs: z.number(),
        overduePayments: z.number(),
        failed: z.number(),
        waiting: z.number(),
        active: z.number(),
      })
      .nullable(),
  }),
);

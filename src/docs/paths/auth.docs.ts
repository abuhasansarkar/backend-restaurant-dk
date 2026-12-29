import { z } from 'zod';
import {
  changeEmailBody,
  confirmEmailBody,
  forgotPasswordBody,
  loginBody,
  otpRequestBody,
  otpVerifyBody,
  profileBody,
  registerBody,
  resendVerificationBody,
  resetPasswordBody,
  tokenBody,
  totpVerifyBody,
  verifyEmailCodeBody,
} from '../../validators/auth.validators.js';
import { MERCHANT_STATUSES, RESTAURANT_STATUSES, STAFF_ROLES } from '../../models/merchants.js';
import { problemResponse, registry } from '../registry.js';

export const SessionSchema = registry.register(
  'Session',
  z.object({
    user: z.object({
      id: z.uuid(),
      email: z.string().nullable(),
      emailVerified: z.boolean(),
      pendingEmail: z
        .string()
        .nullable()
        .openapi({ description: 'New address waiting for its 6-digit code (F31)' }),
      hasPassword: z
        .boolean()
        .openapi({ description: 'false = signed up with Google or Apple, no password yet' }),
      phone: z.string().nullable(),
      phoneVerified: z.boolean(),
      firstName: z.string().nullable(),
      lastName: z.string().nullable(),
      locale: z.enum(['da', 'en']),
      kind: z.enum(['person', 'device']).openapi({ description: 'device = kitchen screen (F15)' }),
    }),
    admin: z.object({ role: z.enum(['super', 'support', 'sales']), mfa: z.boolean() }).nullable(),
    memberships: z.array(
      z.object({
        merchantId: z.uuid(),
        merchantName: z.string(),
        merchantStatus: z.enum(MERCHANT_STATUSES),
        isOwner: z.boolean(),
        restaurants: z.array(
          z.object({
            id: z.uuid(),
            name: z.string(),
            /** Lets the back office open a live restaurant first (draft ones have no orders). */
            status: z.enum(RESTAURANT_STATUSES),
            roles: z.array(z.enum([...STAFF_ROLES, 'owner'])),
          }),
        ),
      }),
    ),
  }),
);

const json = (schema: z.ZodType) => ({ content: { 'application/json': { schema } } });
const body = (schema: z.ZodType) => ({ body: json(schema) });
const csrfNote =
  'Browser requests that carry session cookies must send the `rdk_csrf` cookie value in the `x-csrf-token` header.';

const errors = {
  400: problemResponse('Validation error (VALIDATION_FAILED, WEAK_PASSWORD, OTP_INVALID, …)'),
  429: problemResponse('Rate limited'),
};

registry.registerPath({
  method: 'post',
  path: '/api/v1/auth/register',
  tags: ['Auth'],
  summary: 'Register a customer (always 202; a verification email is sent)',
  request: body(registerBody),
  responses: {
    202: { description: 'Accepted', ...json(z.object({ status: z.literal('check_your_email') })) },
    ...errors,
  },
});

registry.registerPath({
  method: 'post',
  path: '/api/v1/auth/login',
  tags: ['Auth'],
  summary: 'Log in with email and password',
  description:
    'Sets `rdk_access` and `rdk_refresh` cookies. Admin accounts get a TOTP challenge instead. ' +
    '`portal` names the sign-in page: `admin` accepts only admin accounts, `customer` and ' +
    '`merchant` refuse admin accounts (`WRONG_PORTAL`, with `portal` = the page to use).',
  request: body(loginBody),
  responses: {
    200: {
      description: 'Session, or a TOTP challenge for admins',
      ...json(
        z.union([
          SessionSchema,
          z.object({ challenge: z.literal('totp'), challengeToken: z.string() }),
        ]),
      ),
    },
    401: problemResponse('INVALID_CREDENTIALS'),
    403: problemResponse('ACCOUNT_BLOCKED or WRONG_PORTAL'),
    ...errors,
  },
});

registry.registerPath({
  method: 'post',
  path: '/api/v1/auth/admin/totp/verify',
  tags: ['Auth'],
  summary: 'Complete admin login with a TOTP code',
  request: body(totpVerifyBody),
  responses: {
    200: { description: 'Admin session', ...json(SessionSchema) },
    401: problemResponse('TOTP_INVALID, CHALLENGE_EXPIRED'),
    ...errors,
  },
});

registry.registerPath({
  method: 'post',
  path: '/api/v1/auth/refresh',
  tags: ['Auth'],
  summary: 'Rotate the refresh token and get a new access token',
  description: `Uses the \`rdk_refresh\` cookie. Reusing an old refresh token logs out every device of that session. ${csrfNote}`,
  responses: {
    200: { description: 'New session', ...json(SessionSchema) },
    401: problemResponse('SESSION_INVALID, TOKEN_REUSED'),
  },
});

registry.registerPath({
  method: 'post',
  path: '/api/v1/auth/logout',
  tags: ['Auth'],
  summary: 'Log out this session',
  description: csrfNote,
  responses: { 204: { description: 'Logged out' } },
});

registry.registerPath({
  method: 'post',
  path: '/api/v1/auth/logout-all',
  tags: ['Auth'],
  summary: 'Log out all sessions of the current user',
  description: csrfNote,
  responses: {
    204: { description: 'Logged out everywhere' },
    401: problemResponse('UNAUTHORIZED'),
  },
});

registry.registerPath({
  method: 'post',
  path: '/api/v1/auth/verify-email',
  tags: ['Auth'],
  summary: 'Confirm an email address with the emailed token',
  request: body(tokenBody),
  responses: { 204: { description: 'Verified' }, 400: problemResponse('TOKEN_INVALID') },
});

registry.registerPath({
  method: 'post',
  path: '/api/v1/auth/verify-email/code',
  tags: ['Auth'],
  summary: 'Verify the email with the 6-digit code from the email',
  description:
    'The verification email carries a link (24 hours) and a 6-digit code (30 minutes). Only the newest code works; five wrong tries end it. An unknown, inactive or already verified address answers `OTP_EXPIRED`. Using the code also ends the link, and the other way round. Limits: 20 per IP and 10 per address per 15 min.',
  request: body(verifyEmailCodeBody),
  responses: {
    204: { description: 'Verified' },
    400: problemResponse('OTP_INVALID (with attemptsLeft), OTP_EXPIRED'),
    429: problemResponse('Rate limited'),
  },
});

registry.registerPath({
  method: 'post',
  path: '/api/v1/auth/verify-email/resend',
  tags: ['Auth'],
  summary: 'Send the verification email again (always 202)',
  description:
    'A new link and code; the older code stops working. The answer is the same for every address: only an active, unverified account gets an email. Limits: 10 per IP per hour, 3 per address per 15 min and 10 per day.',
  request: body(resendVerificationBody),
  responses: {
    202: {
      description: 'Accepted',
      ...json(z.object({ status: z.literal('check_your_email') })),
    },
    ...errors,
  },
});

registry.registerPath({
  method: 'post',
  path: '/api/v1/auth/password/forgot',
  tags: ['Auth'],
  summary: 'Request a password reset email (always 202)',
  request: body(forgotPasswordBody),
  responses: { 202: { description: 'Accepted' }, ...errors },
});

registry.registerPath({
  method: 'post',
  path: '/api/v1/auth/password/reset',
  tags: ['Auth'],
  summary: 'Set a new password with the emailed token (logs out all sessions)',
  request: body(resetPasswordBody),
  responses: {
    204: { description: 'Password changed' },
    400: problemResponse('TOKEN_INVALID, WEAK_PASSWORD'),
  },
});

registry.registerPath({
  method: 'post',
  path: '/api/v1/auth/otp/request',
  tags: ['Auth'],
  summary: 'Send an SMS code',
  description:
    '`verify_phone` requires a signed-in user; `guest_checkout` is public. Limits: 3 per phone per 15 min, 10 per day, 5 per IP per hour. ' +
    '`codeRequired` is false only in local development with DEV_SKIP_PHONE_OTP=true: no SMS is sent and `/auth/otp/verify` accepts any 6 digits.',
  request: body(otpRequestBody),
  responses: {
    202: {
      description: 'Code sent',
      ...json(
        z.object({ phone: z.string(), expiresInSeconds: z.number(), codeRequired: z.boolean() }),
      ),
    },
    400: problemResponse('PHONE_INVALID'),
    429: problemResponse('OTP_RATE_LIMITED'),
    503: problemResponse('SMS_UNAVAILABLE'),
  },
});

registry.registerPath({
  method: 'post',
  path: '/api/v1/auth/otp/verify',
  tags: ['Auth'],
  summary: 'Verify an SMS code',
  description:
    '`verify_phone` returns the updated session; `guest_checkout` sets the `rdk_guest` cookie (7 days).',
  request: body(otpVerifyBody),
  responses: {
    200: {
      description: 'Verified',
      ...json(z.union([SessionSchema, z.object({ guest: z.object({ phone: z.string() }) })])),
    },
    400: problemResponse('OTP_INVALID, OTP_EXPIRED'),
    409: problemResponse('PHONE_IN_USE'),
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/v1/me/session',
  tags: ['Me'],
  summary: 'The signed-in user',
  responses: {
    200: { description: 'Session', ...json(SessionSchema) },
    401: problemResponse('UNAUTHORIZED'),
  },
});

// ---------- Own profile (F31) ----------

const ownSession = { 200: { description: 'The changed user', ...json(SessionSchema) } };

registry.registerPath({
  method: 'patch',
  path: '/api/v1/me/profile',
  tags: ['Me'],
  summary: 'Change my name',
  request: body(profileBody),
  responses: { ...ownSession, ...errors, 401: problemResponse('UNAUTHORIZED') },
});
registry.registerPath({
  method: 'post',
  path: '/api/v1/me/email/change',
  tags: ['Me'],
  summary: 'Change my email: sends a 6-digit code to the new address',
  description:
    'Needs the password. The old address keeps working until the code is confirmed, and gets a notice. The answer is the same when the new address belongs to another account. Limit: 5 per hour.',
  request: body(changeEmailBody),
  responses: {
    202: { description: 'Code sent', ...json(z.object({ email: z.string() })) },
    ...errors,
    401: problemResponse('UNAUTHORIZED'),
    403: problemResponse('REAUTH_FAILED (wrong password), ADMIN_ACCOUNT'),
    409: problemResponse('PASSWORD_REQUIRED (Google/Apple account without one), EMAIL_UNCHANGED'),
  },
});
registry.registerPath({
  method: 'post',
  path: '/api/v1/me/email/confirm',
  tags: ['Me'],
  summary: 'Confirm the new email with its code',
  description: 'The code works for 30 minutes and 5 tries. Other sessions are signed out.',
  request: body(confirmEmailBody),
  responses: {
    ...ownSession,
    ...errors,
    400: problemResponse('OTP_INVALID (details.attemptsLeft), OTP_EXPIRED'),
    401: problemResponse('UNAUTHORIZED'),
    409: problemResponse('EMAIL_IN_USE'),
  },
});
registry.registerPath({
  method: 'delete',
  path: '/api/v1/me/email/change',
  tags: ['Me'],
  summary: 'Forget an email change that was not confirmed',
  responses: { 204: { description: 'Forgotten' }, 401: problemResponse('UNAUTHORIZED') },
});

// ---------- Sign in with Google (F02 §13) and Apple (F36) ----------

registry.registerPath({
  method: 'get',
  path: '/api/v1/auth/providers',
  tags: ['Auth'],
  summary: 'Which outside sign-in providers are on',
  description:
    'The website shows a button only when its value is true. `appleNative`: the iPhone app may use Sign in with Apple.',
  responses: {
    200: {
      description: 'Providers',
      ...json(z.object({ google: z.boolean(), apple: z.boolean(), appleNative: z.boolean() })),
    },
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/v1/auth/google/start',
  tags: ['Auth'],
  summary: 'Start Sign in with Google (browser navigation, 302)',
  description:
    'Customers only. Sets a short-lived signed `rdk_oauth` cookie (state, nonce, PKCE verifier; 10 min) and redirects to Google. Invalid optional values are ignored. When Google sign-in is off, redirects to `/login?error=google_unavailable`. Limit: 30 per IP per 15 min.',
  request: {
    query: z.object({
      locale: z.enum(['da', 'en']).optional().openapi({ description: 'Default da' }),
      next: z
        .string()
        .optional()
        .openapi({ description: 'Relative path to return to, e.g. /r/demo-pizzeria' }),
      mobileChallenge: z.string().optional().openapi({
        description:
          'Base64url SHA-256 of the native app verifier. Requests a single-use exchange code.',
      }),
      login_hint: z.string().optional().openapi({ description: "Pre-fills Google's chooser" }),
    }),
  },
  responses: {
    302: { description: "To Google's account chooser (or back to /login with an error)" },
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/v1/auth/google/callback',
  tags: ['Auth'],
  summary: 'Google returns here (browser navigation, 302)',
  description:
    'Checks the state against the `rdk_oauth` cookie, swaps the code for an ID token and verifies it, then signs in: by the Google account; else by linking Google to the account with the same verified email (an unverified account loses its password and sessions); else creates a customer. Success sets the session cookies and redirects to `/login/google?next=…`; failures redirect to `/login?error=` google_cancelled | google_failed | google_unverified | google_business (admin, staff and device accounts) | google_mismatch | blocked | google_unavailable.',
  request: {
    query: z.object({
      code: z.string().optional(),
      state: z.string().optional(),
      error: z.string().optional(),
    }),
  },
  responses: { 302: { description: 'To the web app' } },
});

registry.registerPath({
  method: 'get',
  path: '/api/v1/auth/apple/start',
  tags: ['Auth'],
  summary: 'Start Sign in with Apple (browser navigation, 302)',
  description:
    'As `/auth/google/start`, for Apple. Off: redirects to `/login?error=apple_unavailable`.',
  request: {
    query: z.object({
      locale: z.enum(['da', 'en']).optional(),
      next: z.string().optional(),
      mobileChallenge: z.string().optional(),
    }),
  },
  responses: { 302: { description: "To Apple's sign-in page (or back to /login with an error)" } },
});
registry.registerPath({
  method: 'post',
  path: '/api/v1/auth/apple/callback',
  tags: ['Auth'],
  summary: 'Apple posts the result here (browser navigation, 303 to the GET callback)',
  responses: { 303: { description: 'To GET /auth/apple/callback' } },
});
registry.registerPath({
  method: 'get',
  path: '/api/v1/auth/apple/callback',
  tags: ['Auth'],
  summary: 'Finishes Sign in with Apple (browser navigation, 302)',
  description:
    'Same rules and outcomes as the Google callback, with `apple_` instead of `google_` in the error names.',
  request: {
    query: z.object({
      state: z.string().optional(),
      code: z.string().optional(),
      error: z.string().optional(),
    }),
  },
  responses: { 302: { description: 'Back to the web app' } },
});

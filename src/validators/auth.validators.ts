import { z } from 'zod';
import { PHONE_OTP_PURPOSES } from '../models/auth.js';
import { LOCALES } from '../models/users.js';

// Detailed password rules (length, common, breached) are checked in the service so the client
// gets a precise WEAK_PASSWORD reason. Here we only bound the size.
const password = z.string().min(1).max(128);
const email = z.email().max(254);
const phone = z.string().min(6).max(24);

export const registerBody = z.object({
  email,
  password,
  firstName: z.string().trim().min(1).max(80),
  lastName: z.string().trim().min(1).max(80),
  locale: z.enum(LOCALES).default('da'),
});

/**
 * Which sign-in page the request comes from. `admin` accepts only admin accounts; `customer` and
 * `merchant` refuse them (the same person account works on both). Omitted = any account.
 */
export const LOGIN_PORTALS = ['customer', 'merchant', 'admin'] as const;
export type LoginPortal = (typeof LOGIN_PORTALS)[number];

export const loginBody = z.object({ email, password, portal: z.enum(LOGIN_PORTALS).optional() });

export const totpVerifyBody = z.object({
  challengeToken: z.string().min(10).max(2000),
  code: z.string().regex(/^\d{6}$/),
});

export const tokenBody = z.object({ token: z.string().min(10).max(200) });

export const forgotPasswordBody = z.object({ email });

/** A fresh verification email (link and code). */
export const resendVerificationBody = z.object({ email });

/** The 6-digit code from the verification email. */
export const verifyEmailCodeBody = z.object({ email, code: z.string().regex(/^\d{6}$/) });

export const resetPasswordBody = z.object({
  token: z.string().min(10).max(200),
  password,
});

export const otpRequestBody = z.object({
  phone,
  purpose: z.enum(PHONE_OTP_PURPOSES),
  locale: z.enum(LOCALES).optional(),
});

export const otpVerifyBody = z.object({
  phone,
  purpose: z.enum(PHONE_OTP_PURPOSES),
  code: z.string().regex(/^\d{6}$/),
});

/** F31: a person's own name. */
export const profileBody = z
  .object({
    firstName: z.string().trim().min(1).max(80),
    lastName: z.string().trim().min(1).max(80),
  })
  .strict();

/** F31: a code goes to the new address; the password proves it is the account's owner. */
export const changeEmailBody = z.object({ email, password }).strict();
export const confirmEmailBody = z.object({ code: z.string().regex(/^\d{6}$/) }).strict();

export type ProfileBody = z.infer<typeof profileBody>;
export type ChangeEmailBody = z.infer<typeof changeEmailBody>;
export type ConfirmEmailBody = z.infer<typeof confirmEmailBody>;
export type RegisterBody = z.infer<typeof registerBody>;
export type LoginBody = z.infer<typeof loginBody>;
export type TotpVerifyBody = z.infer<typeof totpVerifyBody>;
export type TokenBody = z.infer<typeof tokenBody>;
export type ForgotPasswordBody = z.infer<typeof forgotPasswordBody>;
export type ResendVerificationBody = z.infer<typeof resendVerificationBody>;
export type VerifyEmailCodeBody = z.infer<typeof verifyEmailCodeBody>;
export type ResetPasswordBody = z.infer<typeof resetPasswordBody>;
export type OtpRequestBody = z.infer<typeof otpRequestBody>;
export type OtpVerifyBody = z.infer<typeof otpVerifyBody>;

/** A path inside the app to return to ("/r/pizza?x=1"); never another site ("//evil", "\\evil"). */
export const returnPath = z
  .string()
  .max(500)
  .regex(/^\/(?![/\\])[^\s\\]*$/);

/** GET /auth/google/start (a browser navigation). Bad optional values are dropped, not refused. */
export const googleStartQuery = z.object({
  mobileChallenge: z
    .string()
    .regex(/^[A-Za-z0-9_-]{43}$/)
    .optional(),
  locale: z.enum(LOCALES).catch('da').default('da'),
  next: returnPath.optional().catch(undefined),
  /** Pre-fills Google's account chooser. */
  login_hint: email.optional().catch(undefined),
});
export type GoogleStartQuery = z.infer<typeof googleStartQuery>;

/** GET /auth/google/callback: what Google appends (other parameters are ignored). */
export const googleCallbackQuery = z.object({
  state: z.string().max(200).optional(),
  code: z.string().max(4000).optional(),
  /** e.g. access_denied when the person pressed Cancel. */
  error: z.string().max(200).optional(),
});

/** POST /auth/apple/callback: Apple's form post (`user` is JSON, only on the first sign-in). */
export const appleFormBody = z.object({
  state: z.string().max(200).optional(),
  code: z.string().max(4000).optional(),
  error: z.string().max(200).optional(),
  user: z.string().max(4000).optional(),
});

/** POST /mobile/auth/apple: what iOS returned; `nonce` is the raw value (iOS got its SHA-256). */
export const appleNativeBody = z
  .object({
    identityToken: z.string().min(10).max(8000),
    nonce: z.string().regex(/^[\w.~-]{32,128}$/),
    authorizationCode: z.string().min(1).max(4000).optional(),
    firstName: z.string().trim().max(80).nullish(),
    lastName: z.string().trim().max(80).nullish(),
    locale: z.enum(LOCALES).default('da'),
  })
  .strict();
export type AppleNativeBody = z.infer<typeof appleNativeBody>;

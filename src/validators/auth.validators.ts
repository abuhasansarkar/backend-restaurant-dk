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

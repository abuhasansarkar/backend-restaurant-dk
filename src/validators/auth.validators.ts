import { z } from 'zod';
import { OTP_PURPOSES } from '../models/auth.js';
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

export const loginBody = z.object({ email, password });

export const totpVerifyBody = z.object({
  challengeToken: z.string().min(10).max(2000),
  code: z.string().regex(/^\d{6}$/),
});

export const tokenBody = z.object({ token: z.string().min(10).max(200) });

export const forgotPasswordBody = z.object({ email });

export const resetPasswordBody = z.object({
  token: z.string().min(10).max(200),
  password,
});

export const otpRequestBody = z.object({
  phone,
  purpose: z.enum(OTP_PURPOSES),
  locale: z.enum(LOCALES).optional(),
});

export const otpVerifyBody = z.object({
  phone,
  purpose: z.enum(OTP_PURPOSES),
  code: z.string().regex(/^\d{6}$/),
});

export type RegisterBody = z.infer<typeof registerBody>;
export type LoginBody = z.infer<typeof loginBody>;
export type TotpVerifyBody = z.infer<typeof totpVerifyBody>;
export type TokenBody = z.infer<typeof tokenBody>;
export type ForgotPasswordBody = z.infer<typeof forgotPasswordBody>;
export type ResetPasswordBody = z.infer<typeof resetPasswordBody>;
export type OtpRequestBody = z.infer<typeof otpRequestBody>;
export type OtpVerifyBody = z.infer<typeof otpVerifyBody>;

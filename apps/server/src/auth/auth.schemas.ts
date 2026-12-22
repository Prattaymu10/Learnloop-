import { z } from 'zod';

/** E.164 phone numbers, e.g. +8801712345678. */
export const PHONE_PATTERN = /^\+[1-9]\d{7,14}$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function normalizePhone(raw: string): string {
  return raw.trim().replace(/[\s\-()]/g, '');
}

export const phoneSchema = z
  .string()
  .trim()
  .transform(normalizePhone)
  .pipe(z.string().regex(PHONE_PATTERN, 'Phone must be in E.164 format, e.g. +8801712345678'));

export const emailSchema = z
  .string()
  .trim()
  .max(254)
  .regex(EMAIL_PATTERN, 'Invalid email address')
  .transform((value) => value.toLowerCase());

export const fullNameSchema = z.string().trim().min(1, 'Full name is required').max(120);

export const passwordSchema = z
  .string()
  .min(8, 'Password must be at least 8 characters')
  .max(128, 'Password must be at most 128 characters');

export const codeSchema = z.string().trim().regex(/^\d{6}$/, 'Code must be 6 digits');

const optionalPhone = z.preprocess(
  (value) => (value === '' || value === null ? undefined : value),
  phoneSchema.optional(),
);

const optionalDate = z.preprocess(
  (value) => (value === '' || value === null ? undefined : value),
  z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'dateOfBirth must be YYYY-MM-DD')
    .optional(),
);

/**
 * Email + password signup. Phone-only signup goes through the OTP flow
 * (`/auth/otp/request` then `/auth/otp/verify` with `fullName`), which proves
 * ownership of the phone number before the account is created.
 */
export const signupSchema = z.object({
  fullName: fullNameSchema,
  email: emailSchema,
  password: passwordSchema,
  phone: optionalPhone,
  dateOfBirth: optionalDate,
});

export const loginSchema = z.object({
  email: emailSchema,
  password: z.string().min(1).max(128),
});

export const otpRequestSchema = z.object({
  phone: phoneSchema,
});

export const otpVerifySchema = z.object({
  phone: phoneSchema,
  code: codeSchema,
  /** Required only when the phone number does not belong to an account yet. */
  fullName: fullNameSchema.optional(),
});

export const twoFactorVerifySchema = z.object({
  challengeToken: z.string().min(10),
  code: codeSchema,
});

export const totpCodeSchema = z.object({
  code: codeSchema,
});

export const totpDisableSchema = z.object({
  code: codeSchema,
  password: z.string().min(1).max(128).optional(),
});

export const switchInstitutionSchema = z.object({
  institutionId: z.string().uuid('institutionId must be a UUID'),
});

export type SignupInput = z.infer<typeof signupSchema>;
export type LoginInput = z.infer<typeof loginSchema>;
export type OtpVerifyInput = z.infer<typeof otpVerifySchema>;
export type TwoFactorVerifyInput = z.infer<typeof twoFactorVerifySchema>;

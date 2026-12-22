import { describe, expect, it } from 'vitest';
import {
  loginSchema,
  normalizePhone,
  otpVerifySchema,
  signupSchema,
} from './auth.schemas';

describe('auth schemas', () => {
  it('normalizes phone numbers and rejects non-E.164 input', () => {
    expect(normalizePhone(' +880 1712-345678 ')).toBe('+8801712345678');
    expect(() => signupSchema.parse({ fullName: 'A', email: 'a@b.co', password: 'password1', phone: '01712345678' })).toThrow();
  });

  it('normalizes emails to lowercase and trims names', () => {
    const parsed = signupSchema.parse({
      fullName: '  Ayesha Rahman  ',
      email: '  AYESHA@Example.COM ',
      password: 'correct horse battery',
    });
    expect(parsed.email).toBe('ayesha@example.com');
    expect(parsed.fullName).toBe('Ayesha Rahman');
  });

  it('enforces the password policy', () => {
    expect(() =>
      signupSchema.parse({ fullName: 'A', email: 'a@b.co', password: 'short' }),
    ).toThrow(/at least 8/);
    expect(() =>
      signupSchema.parse({ fullName: 'A', email: 'a@b.co', password: 'x'.repeat(129) }),
    ).toThrow(/at most 128/);
  });

  it('requires a 6-digit OTP code', () => {
    expect(otpVerifySchema.safeParse({ phone: '+8801712345678', code: '12345' }).success).toBe(false);
    expect(otpVerifySchema.safeParse({ phone: '+8801712345678', code: '12345a' }).success).toBe(false);
    expect(otpVerifySchema.safeParse({ phone: '+8801712345678', code: '123456' }).success).toBe(true);
  });

  it('validates login input', () => {
    expect(loginSchema.safeParse({ email: 'not-an-email', password: 'x' }).success).toBe(false);
    expect(loginSchema.safeParse({ email: 'user@example.com', password: 'x' }).success).toBe(true);
  });
});

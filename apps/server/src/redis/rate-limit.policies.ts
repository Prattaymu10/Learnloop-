/**
 * Central Redis rate-limit policy catalogue (FR-1.12).
 *
 * Every fixed-window counter in the API should be declared here so limits are
 * reviewable in one place and shared between service calls and the
 * `@RateLimit(...)` route guard. Keys keep the historical
 * `learnloop:rl:<keyPrefix>:<subject>` shape used by the auth verification
 * suites.
 */

export interface RateLimitPolicy {
  limit: number;
  windowSeconds: number;
  /** Prefix of the Redis key (without the `learnloop:rl:` namespace). */
  keyPrefix: string;
  description: string;
}

export const RATE_LIMITS = {
  otpSendPerPhone: {
    limit: 5,
    windowSeconds: 3600,
    keyPrefix: 'otp:send:phone',
    description: '5 OTP sends per phone number per hour',
  },
  otpSendPerIp: {
    limit: 20,
    windowSeconds: 3600,
    keyPrefix: 'otp:send:ip',
    description: '20 OTP sends per IP address per hour',
  },
  otpVerifyPerPhone: {
    limit: 15,
    windowSeconds: 900,
    keyPrefix: 'otp:verify:phone',
    description: '15 OTP verification attempts per phone number per 15 minutes',
  },
  otpVerifyPerIp: {
    limit: 60,
    windowSeconds: 900,
    keyPrefix: 'otp:verify:ip',
    description: '60 OTP verification attempts per IP address per 15 minutes',
  },
  loginPerIp: {
    limit: 60,
    windowSeconds: 900,
    keyPrefix: 'login:ip',
    description: '60 password login attempts per IP address per 15 minutes',
  },
  loginPerEmail: {
    limit: 10,
    windowSeconds: 900,
    keyPrefix: 'login:email',
    description: '10 password login attempts per email per 15 minutes',
  },
  twoFactorPerChallenge: {
    limit: 10,
    windowSeconds: 300,
    keyPrefix: '2fa:challenge',
    description: '10 TOTP verification attempts per 2FA challenge per 5 minutes',
  },
  impersonationStartPerAdmin: {
    limit: 10,
    windowSeconds: 300,
    keyPrefix: 'impersonate:start:admin',
    description: '10 impersonation starts per platform admin per 5 minutes',
  },
  tutorMessagesPerUser: {
    limit: 30,
    windowSeconds: 3600,
    keyPrefix: 'tutor:msg:user',
    description: '30 AI tutor messages per user per hour',
  },
  chatMessagesPerUser: {
    limit: 60,
    windowSeconds: 60,
    keyPrefix: 'chat:msg:user',
    description: '60 chat messages per user per minute',
  },
} as const satisfies Record<string, RateLimitPolicy>;

export type RateLimitPolicyName = keyof typeof RATE_LIMITS;

/** Redis key (without `learnloop:rl:` prefix) for a policy + subject. */
export function rateLimitKey(policyName: RateLimitPolicyName, subject: string): string {
  const policy = RATE_LIMITS[policyName];
  return `${policy.keyPrefix}:${subject}`;
}

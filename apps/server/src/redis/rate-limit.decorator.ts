import { SetMetadata } from '@nestjs/common';
import type { RateLimitPolicyName } from './rate-limit.policies';

export const RATE_LIMIT_KEY = 'learnloop:rate-limit';

export type RateLimitSubject = 'user' | 'ip' | 'institution';

export interface RateLimitMetadata {
  policy: RateLimitPolicyName;
  /** How to derive the counter subject from the request (default: user). */
  subject?: RateLimitSubject;
  /** Optional deterministic key override for composite limits. */
  subjectKey?: (req: {
    user?: { sub?: string; inst?: string };
    ip?: string;
  }) => string | undefined;
}

/**
 * Applies a named policy from `RATE_LIMITS` through `RateLimitGuard`.
 * Must be paired with `JwtAuthGuard` when using the default `user` subject so
 * `req.user` is populated first:
 *
 *   @UseGuards(JwtAuthGuard, RateLimitGuard)
 *   @RateLimit('tutorMessagesPerUser')
 */
export function RateLimit(
  policy: RateLimitPolicyName,
  options: Omit<RateLimitMetadata, 'policy'> = {},
): MethodDecorator & ClassDecorator {
  return SetMetadata(RATE_LIMIT_KEY, { policy, ...options } satisfies RateLimitMetadata);
}

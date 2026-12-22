import { HttpException, HttpStatus, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { RATE_LIMITS, rateLimitKey, type RateLimitPolicyName } from './rate-limit.policies';
import { RedisService } from './redis.service';

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

/**
 * Fixed-window Redis rate limiter (FR-1.12).
 * Fails closed (503) if Redis is unreachable so auth endpoints never run unthrottled.
 */
@Injectable()
export class RateLimitService {
  constructor(private readonly redis: RedisService) {}

  async consume(key: string, limit: number, windowSeconds: number): Promise<RateLimitResult> {
    try {
      const client = await this.redis.getReadyClient();
      const redisKey = `learnloop:rl:${key}`;
      const count = await client.incr(redisKey);
      if (count === 1) {
        await client.expire(redisKey, windowSeconds);
      }
      let ttl = count === 1 ? windowSeconds : await client.ttl(redisKey);
      if (ttl < 0) {
        await client.expire(redisKey, windowSeconds);
        ttl = windowSeconds;
      }
      const allowed = count <= limit;
      return {
        allowed,
        remaining: Math.max(0, limit - count),
        retryAfterSeconds: allowed ? 0 : Math.max(1, ttl),
      };
    } catch {
      throw new ServiceUnavailableException('Rate limiting service is unavailable');
    }
  }

  async assert(key: string, limit: number, windowSeconds: number): Promise<void> {
    const result = await this.consume(key, limit, windowSeconds);
    if (!result.allowed) {
      throw new HttpException(
        {
          title: 'Too Many Requests',
          detail: 'Too many attempts. Please try again later.',
          retryAfterSeconds: result.retryAfterSeconds,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  /** Consume one unit of a named policy from `RATE_LIMITS` for `subject`. */
  consumePolicy(policyName: RateLimitPolicyName, subject: string): Promise<RateLimitResult> {
    const policy = RATE_LIMITS[policyName];
    return this.consume(rateLimitKey(policyName, subject), policy.limit, policy.windowSeconds);
  }

  /** Assert a named policy from `RATE_LIMITS` for `subject` (429 with retryAfter). */
  async assertPolicy(policyName: RateLimitPolicyName, subject: string): Promise<void> {
    const policy = RATE_LIMITS[policyName];
    await this.assert(
      rateLimitKey(policyName, subject),
      policy.limit,
      policy.windowSeconds,
    );
  }
}

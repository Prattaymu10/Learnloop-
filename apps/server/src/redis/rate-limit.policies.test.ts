import {
  ExecutionContext,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { describe, expect, it, vi } from 'vitest';
import { RATE_LIMIT_KEY, type RateLimitMetadata } from './rate-limit.decorator';
import { RateLimitGuard } from './rate-limit.guard';
import { RATE_LIMITS, rateLimitKey } from './rate-limit.policies';

describe('rate-limit policy catalogue (FR-1.12)', () => {
  it('pins the required auth, tutor and chat limits', () => {
    expect(RATE_LIMITS.otpSendPerPhone).toMatchObject({ limit: 5, windowSeconds: 3600 });
    expect(RATE_LIMITS.otpSendPerIp).toMatchObject({ limit: 20, windowSeconds: 3600 });
    expect(RATE_LIMITS.tutorMessagesPerUser).toMatchObject({ limit: 30, windowSeconds: 3600 });
    expect(RATE_LIMITS.chatMessagesPerUser).toMatchObject({ limit: 60, windowSeconds: 60 });
    expect(RATE_LIMITS.impersonationStartPerAdmin).toMatchObject({
      limit: 10,
      windowSeconds: 300,
    });
    for (const policy of Object.values(RATE_LIMITS)) {
      expect(policy.limit).toBeGreaterThan(0);
      expect(policy.windowSeconds).toBeGreaterThan(0);
      expect(policy.keyPrefix.length).toBeGreaterThan(0);
    }
  });

  it('keeps stable Redis key prefixes used by the auth suites', () => {
    expect(rateLimitKey('otpSendPerPhone', '+8801712345678')).toBe(
      'otp:send:phone:+8801712345678',
    );
    expect(rateLimitKey('loginPerEmail', 'User@Example.com')).toBe('login:email:User@Example.com');
    expect(rateLimitKey('tutorMessagesPerUser', 'user-1')).toBe('tutor:msg:user:user-1');
    expect(rateLimitKey('chatMessagesPerUser', 'user-1')).toBe('chat:msg:user:user-1');
  });
});

function makeContext(request: Record<string, unknown>): ExecutionContext {
  return {
    switchToHttp: () => ({ getRequest: () => request }),
    getHandler: () => undefined,
    getClass: () => undefined,
  } as unknown as ExecutionContext;
}

describe('RateLimitGuard', () => {
  function setup(metadata: RateLimitMetadata | undefined) {
    const reflector = { getAllAndOverride: vi.fn(() => metadata) } as unknown as Reflector;
    const rateLimit = { assertPolicy: vi.fn(async () => undefined) };
    const guard = new RateLimitGuard(reflector, rateLimit as never);
    return { guard, rateLimit, reflector };
  }

  it('passes through routes without @RateLimit metadata', async () => {
    const { guard, rateLimit, reflector } = setup(undefined);
    await expect(guard.canActivate(makeContext({}))).resolves.toBe(true);
    expect(reflector.getAllAndOverride).toHaveBeenCalledWith(RATE_LIMIT_KEY, [undefined, undefined]);
    expect(rateLimit.assertPolicy).not.toHaveBeenCalled();
  });

  it('keys the counter by authenticated user by default', async () => {
    const { guard, rateLimit } = setup({ policy: 'tutorMessagesPerUser' });
    await expect(
      guard.canActivate(makeContext({ user: { sub: 'user-7', inst: 'inst-1' }, ip: '127.0.0.1' })),
    ).resolves.toBe(true);
    expect(rateLimit.assertPolicy).toHaveBeenCalledWith('tutorMessagesPerUser', 'user-7');
  });

  it('supports ip and institution subjects', async () => {
    const byIp = setup({ policy: 'loginPerIp', subject: 'ip' });
    await byIp.guard.canActivate(makeContext({ ip: '203.0.113.9' }));
    expect(byIp.rateLimit.assertPolicy).toHaveBeenCalledWith('loginPerIp', '203.0.113.9');

    const byInstitution = setup({ policy: 'chatMessagesPerUser', subject: 'institution' });
    await byInstitution.guard.canActivate(makeContext({ user: { sub: 'u', inst: 'inst-9' } }));
    expect(byInstitution.rateLimit.assertPolicy).toHaveBeenCalledWith(
      'chatMessagesPerUser',
      'inst-9',
    );
  });

  it('rejects missing authentication context for user-scoped limits', async () => {
    const { guard } = setup({ policy: 'chatMessagesPerUser' });
    await expect(guard.canActivate(makeContext({ ip: '127.0.0.1' }))).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });
});

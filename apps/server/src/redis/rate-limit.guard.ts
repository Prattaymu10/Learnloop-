import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { RATE_LIMIT_KEY, type RateLimitMetadata, type RateLimitSubject } from './rate-limit.decorator';
import { RateLimitService } from './rate-limit.service';

interface RateLimitedRequest {
  user?: { sub?: string; inst?: string };
  ip?: string;
}

/**
 * Route guard for `@RateLimit(...)` (FR-1.12). The route enables it with
 * `@UseGuards(JwtAuthGuard, RateLimitGuard)` so authentication runs first and
 * the counter can be keyed by the authenticated user, institution or IP.
 */
@Injectable()
export class RateLimitGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly rateLimit: RateLimitService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const metadata = this.reflector.getAllAndOverride<RateLimitMetadata | undefined>(
      RATE_LIMIT_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (!metadata) return true;

    const req = context.switchToHttp().getRequest<RateLimitedRequest>();
    const subject = metadata.subjectKey?.(req) ?? this.resolveSubject(metadata.subject ?? 'user', req);
    await this.rateLimit.assertPolicy(metadata.policy, subject);
    return true;
  }

  private resolveSubject(subject: RateLimitSubject, req: RateLimitedRequest): string {
    if (subject === 'ip') return req.ip ?? 'unknown';
    if (subject === 'institution') {
      if (!req.user?.inst) {
        throw new UnauthorizedException('Missing institution context for rate-limited request');
      }
      return req.user.inst;
    }
    if (!req.user?.sub) {
      throw new UnauthorizedException('Missing authenticated user for rate-limited request');
    }
    return req.user.sub;
  }
}

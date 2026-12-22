import { createParamDecorator, ExecutionContext, UnauthorizedException } from '@nestjs/common';
import type { PolicySubject } from './policy.types';
import type { PermissionsRequest } from './permissions.guard';

/**
 * Injects the `PolicySubject` resolved by `PermissionsGuard` for routes with
 * `@RequirePermission(...)`. Falls back to `req.accessSubject` only; services
 * on routes without the decorator should call `PermissionsService.getSubject`.
 */
export const CurrentSubject = createParamDecorator(
  (_data: unknown, context: ExecutionContext): PolicySubject => {
    const req = context.switchToHttp().getRequest<PermissionsRequest>();
    if (!req.accessSubject) throw new UnauthorizedException('Not authenticated');
    return req.accessSubject;
  },
);

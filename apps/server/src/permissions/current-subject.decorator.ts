import { createParamDecorator, ExecutionContext, ForbiddenException } from '@nestjs/common';
import type { PermissionsRequest } from './permissions.guard';
import type { PolicySubject } from './policy.types';

/**
 * Injects the effective permission subject resolved by PermissionsGuard.
 * Only available on routes carrying `@RequirePermission(...)`.
 */
export const CurrentSubject = createParamDecorator(
  (_data: unknown, context: ExecutionContext): PolicySubject => {
    const req = context.switchToHttp().getRequest<PermissionsRequest>();
    if (!req.accessSubject) {
      throw new ForbiddenException({
        title: 'Forbidden',
        detail: 'Permission subject is not available for this route.',
        code: 'permission_denied',
      });
    }
    return req.accessSubject;
  },
);

import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { AuthenticatedRequest } from './jwt-auth.guard';
import { INSTITUTION_ROLES_KEY } from './institution-roles.decorator';

/**
 * Requires an institution-scoped access token (`inst`/`role` claims from
 * POST /auth/switch-institution) and, when `@InstitutionRoles(...)` is present,
 * checks the token role. Must run after JwtAuthGuard.
 */
@Injectable()
export class InstitutionGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const user = req.user;
    if (!user) throw new UnauthorizedException('Not authenticated');
    if (!user.inst || !user.role) {
      throw new ForbiddenException({
        title: 'Forbidden',
        detail: 'Switch to an institution first (POST /api/v1/auth/switch-institution).',
        code: 'institution_required',
      });
    }
    const allowed = this.reflector.getAllAndOverride<string[] | undefined>(INSTITUTION_ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (allowed && allowed.length > 0 && !allowed.includes(user.role)) {
      throw new ForbiddenException({
        title: 'Forbidden',
        detail: 'Your role does not allow this action.',
        code: 'role_forbidden',
      });
    }
    return true;
  }
}

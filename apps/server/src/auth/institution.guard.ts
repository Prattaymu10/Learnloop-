import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import type { AuthenticatedRequest } from './jwt-auth.guard';

/**
 * Requires an institution-scoped access token (`inst`/`role` claims from
 * POST /auth/switch-institution). Must run after JwtAuthGuard.
 *
 * Fine-grained authorization is handled by `PermissionsGuard` (global,
 * `@RequirePermission`) plus `PolicyService`/SQL visibility fragments.
 */
@Injectable()
export class InstitutionGuard implements CanActivate {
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
    return true;
  }
}

import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { ClsService } from 'nestjs-cls';
import type { AppContextStore } from '../common/context/app-context';
import type { AuthenticatedRequest } from '../auth/jwt-auth.guard';
import { SessionValidatorService } from '../auth/session-validator.service';
import { TokenService } from '../auth/token.service';
import { PermissionsService } from './permissions.service';
import { PolicyService } from './policy.service';
import type { PolicySubject } from './policy.types';
import {
  REQUIRED_PERMISSION_KEY,
  type RequiredPermissionMetadata,
} from './require-permission.decorator';

export interface PermissionsRequest extends Request {
  user?: AuthenticatedRequest['user'];
  accessSubject?: PolicySubject;
}

/**
 * Global permission guard for `@RequirePermission(...)` routes (FR-1.7).
 *
 * Nest runs global guards before route guards (`JwtAuthGuard`), so this guard
 * verifies the bearer token itself when `req.user` is not populated yet and
 * binds userId/institutionId into CLS for RLS. It then resolves the caller's
 * effective permissions from `PermissionsService` (Redis-backed per
 * `(user, institution)`) and:
 *  - rejects callers without an active institution claim (`institution_required`)
 *  - rejects callers missing the permission key (`permission_denied`)
 *  - when the decorator supplies a resource resolver, evaluates
 *    `PolicyService.can(...)` for that concrete resource before allowing.
 *
 * Routes without `@RequirePermission` pass straight through; their own guards
 * (`JwtAuthGuard`, `InstitutionGuard`) keep enforcing authentication/tenant
 * context.
 */
@Injectable()
export class PermissionsGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly tokens: TokenService,
    private readonly permissions: PermissionsService,
    private readonly policy: PolicyService,
    private readonly sessionValidator: SessionValidatorService,
    private readonly cls: ClsService<AppContextStore>,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const required = this.reflector.getAllAndOverride<RequiredPermissionMetadata | undefined>(
      REQUIRED_PERMISSION_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (!required) return true;

    const req = context.switchToHttp().getRequest<PermissionsRequest>();
    const claims = await this.authenticate(req);
    if (!claims.inst || !claims.role) {
      throw new ForbiddenException({
        title: 'Forbidden',
        detail: 'Switch to an institution first (POST /api/v1/auth/switch-institution).',
        code: 'institution_required',
      });
    }

    const subject = await this.permissions.getSubject(claims.sub, claims.inst);
    if (!subject) {
      throw new ForbiddenException({
        title: 'Forbidden',
        detail: 'You do not have an active membership in this institution.',
        code: 'permission_denied',
      });
    }
    req.accessSubject = subject;

    const alternatives = required.options.anyOf ?? [];
    const hasPermission =
      subject.scopes[required.permission] !== undefined ||
      alternatives.some((permission) => subject.scopes[permission] !== undefined);
    if (!hasPermission) {
      throw new ForbiddenException({
        title: 'Forbidden',
        detail:
          required.options.detail ??
          `You do not have permission to perform this action (${required.permission}).`,
        code: 'permission_denied',
      });
    }

    if (required.options.resource && subject.scopes[required.permission] !== undefined) {
      const resource = required.options.resource(req);
      const decision = await this.policy.evaluate(
        subject,
        required.permission,
        resource,
        new Date(),
      );
      if (!decision.allowed) {
        throw new ForbiddenException({
          title: 'Forbidden',
          detail:
            required.options.detail ??
            `You do not have permission to perform this action (${required.permission}).`,
          code: 'permission_denied',
        });
      }
    }
    return true;
  }

  private async authenticate(req: PermissionsRequest) {
    if (req.user) {
      await this.sessionValidator.assertUsable(req.user);
      return req.user;
    }
    const header = req.headers.authorization;
    if (!header || !header.startsWith('Bearer ')) {
      throw new UnauthorizedException('Missing access token');
    }
    const token = header.slice('Bearer '.length).trim();
    if (!token) throw new UnauthorizedException('Missing access token');
    const claims = this.tokens.verifyAccessToken(token);
    await this.sessionValidator.assertUsable(claims);
    req.user = claims;
    this.cls.set('userId', claims.sub);
    if (claims.inst) this.cls.set('institutionId', claims.inst);
    return claims;
  }
}

import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';
import { ClsService } from 'nestjs-cls';
import type { AppContextStore } from '../common/context/app-context';
import { TokenService, type TokenClaims } from './token.service';

export interface AuthenticatedRequest extends Request {
  user?: TokenClaims;
}

/**
 * Verifies the `Authorization: Bearer <jwt>` access token and binds the identity
 * to the per-request CLS context so DatabaseService sets `app.user_id` and (when
 * present) `app.institution_id` for Row-Level Security. Claims are never read
 * from client-controlled headers.
 */
@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private readonly tokens: TokenService,
    private readonly cls: ClsService<AppContextStore>,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const header = req.headers.authorization;
    if (!header || !header.startsWith('Bearer ')) {
      throw new UnauthorizedException('Missing access token');
    }
    const token = header.slice('Bearer '.length).trim();
    if (!token) throw new UnauthorizedException('Missing access token');

    const claims = this.tokens.verifyAccessToken(token);
    req.user = claims;
    this.cls.set('userId', claims.sub);
    if (claims.inst) {
      this.cls.set('institutionId', claims.inst);
    }
    return true;
  }
}

import { Injectable, UnauthorizedException } from '@nestjs/common';
import { impersonationSessions, users } from '@learnloop/db';
import { eq } from 'drizzle-orm';
import { DatabaseService } from '../database/database.service';
import type { TokenClaims } from './token.service';

/**
 * Validates impersonation tokens against the server-side session (FR-1.11).
 *
 * A normal access token is stateless; an impersonated token additionally
 * carries `impersonator.sub` + `impersonationSessionId`. Every guarded request
 * checks that the session exists, has not ended and has not passed its
 * 30-minute expiry, and that the impersonator is still a platform admin. This
 * makes `POST /operator/impersonate/end` revoke access immediately instead of
 * waiting for the token's exp claim.
 */
@Injectable()
export class SessionValidatorService {
  constructor(private readonly db: DatabaseService) {}

  async assertUsable(claims: TokenClaims): Promise<void> {
    const hasImpersonator = Boolean(claims.impersonator);
    const hasSession = Boolean(claims.impersonationSessionId);
    if (!hasImpersonator && !hasSession) return;

    const reject = (): UnauthorizedException =>
      new UnauthorizedException({
        title: 'Unauthorized',
        detail: 'Impersonation session is no longer active.',
        code: 'impersonation_inactive',
      });

    if (!claims.impersonator || !claims.impersonationSessionId || !claims.inst) {
      throw reject();
    }
    const adminId = claims.impersonator.sub;
    const sessionId = claims.impersonationSessionId;
    const institutionId = claims.inst;

    const rows = await this.db.withContext(institutionId, adminId, (tx) =>
      tx
        .select({
          id: impersonationSessions.id,
          institutionId: impersonationSessions.institutionId,
          impersonatorUserId: impersonationSessions.impersonatorUserId,
          targetUserId: impersonationSessions.targetUserId,
          expiresAt: impersonationSessions.expiresAt,
          endedAt: impersonationSessions.endedAt,
        })
        .from(impersonationSessions)
        .where(eq(impersonationSessions.id, sessionId))
        .limit(1),
    );
    const session = rows[0];
    const now = Date.now();
    if (
      !session ||
      session.endedAt !== null ||
      session.expiresAt.getTime() <= now ||
      session.institutionId !== institutionId ||
      session.impersonatorUserId !== adminId ||
      session.targetUserId !== claims.sub
    ) {
      throw reject();
    }

    const admins = await this.db.withUser(adminId, (tx) =>
      tx
        .select({ isPlatformAdmin: users.isPlatformAdmin })
        .from(users)
        .where(eq(users.id, adminId))
        .limit(1),
    );
    if (!admins[0]?.isPlatformAdmin) {
      throw reject();
    }
  }
}

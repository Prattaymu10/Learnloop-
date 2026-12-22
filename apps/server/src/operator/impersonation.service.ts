import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { impersonationSessions, institutions, memberships, roles, users } from '@learnloop/db';
import { and, eq } from 'drizzle-orm';
import { AuditService } from '../audit/audit.service';
import type { ClientMeta, PublicUser } from '../auth/auth.types';
import { toPublicUser } from '../auth/auth.types';
import { IMPERSONATION_TTL_SECONDS, TokenService, type TokenClaims } from '../auth/token.service';
import { DatabaseService } from '../database/database.service';
import { PermissionsService } from '../permissions/permissions.service';
import { requiresGuardianConsent } from '../privacy/age';
import { ROLE_DEFINITIONS, type SystemRole } from '@learnloop/shared';
import type { EndImpersonationInput, ImpersonateInput } from './operator.schemas';

export interface ImpersonationStartResult {
  accessToken: string;
  tokenType: 'Bearer';
  expiresIn: number;
  expiresAt: string;
  sessionId: string;
  impersonation: {
    sessionId: string;
    reason: string;
    startedAt: string;
    expiresAt: string;
    impersonator: { id: string; fullName: string; email: string | null };
    impersonatedUser: PublicUser;
  };
  institution: {
    id: string;
    name: string;
    slug: string;
    timezone: string;
  };
  role: string;
  scopes: Record<string, string>;
}

export interface ImpersonationEndResult {
  ended: true;
  alreadyEnded: boolean;
  sessionId: string;
  endedAt: string;
}

interface InternalUser {
  id: string;
  email: string | null;
  phone: string | null;
  fullName: string;
  dateOfBirth: string | null;
  guardianConsentAt: Date | null;
  isPlatformAdmin: boolean;
}

/**
 * Audited super-admin impersonation (FR-1.11).
 *
 * Rules enforced here and at the RLS/guard layers:
 *  - only users with `users.is_platform_admin = true` may start a session
 *  - access tokens are bearer-only (no refresh token) and expire after 30 min
 *  - nested impersonation and impersonating another platform admin are rejected
 *  - the target must have an active institution-scoped membership; the token
 *    carries the target's `sub`/`inst`/`role`/`scopes` so every RBAC/ABAC and RLS
 *    check evaluates as the target, while `impersonator.sub` + `isid` identify
 *    the real operator server-side
 *  - start and end write append-only `audit_logs` rows with BOTH identities
 *    (`actor_user_id` = admin, `impersonated_user_id` = target) in the same
 *    transaction as the session change
 */
@Injectable()
export class ImpersonationService {
  constructor(
    private readonly db: DatabaseService,
    private readonly tokens: TokenService,
    private readonly permissions: PermissionsService,
    private readonly audit: AuditService,
  ) {}

  async start(
    claims: TokenClaims,
    input: ImpersonateInput,
    meta: ClientMeta,
  ): Promise<ImpersonationStartResult> {
    if (claims.impersonator || claims.impersonationSessionId) {
      throw new ForbiddenException({
        title: 'Forbidden',
        detail: 'Cannot start an impersonation session while already impersonating a user.',
        code: 'impersonation_nested',
      });
    }

    const actor = await this.loadUser(claims.sub);
    if (!actor?.isPlatformAdmin) {
      throw new ForbiddenException({
        title: 'Forbidden',
        detail: 'Only platform super admins can impersonate users.',
        code: 'platform_admin_required',
      });
    }

    if (input.userId === claims.sub) {
      throw new ForbiddenException({
        title: 'Forbidden',
        detail: 'You cannot impersonate yourself.',
        code: 'cannot_impersonate_self',
      });
    }

    const membershipRows = await this.db.withContext(input.institutionId, claims.sub, (tx) =>
      tx
        .select({
          roleKey: roles.key,
          status: memberships.status,
        })
        .from(memberships)
        .innerJoin(roles, eq(roles.id, memberships.roleId))
        .where(
          and(
            eq(memberships.institutionId, input.institutionId),
            eq(memberships.userId, input.userId),
          ),
        )
        .limit(1),
    );
    const membership = membershipRows[0];
    if (!membership || membership.status !== 'active') {
      throw new NotFoundException({
        title: 'Not Found',
        detail: 'The target user is not an active member of this institution.',
        code: 'impersonation_target_not_found',
      });
    }
    const targetRole = membership.roleKey as SystemRole;
    if (!ROLE_DEFINITIONS[targetRole]?.institutionScoped) {
      throw new ForbiddenException({
        title: 'Forbidden',
        detail: 'Platform-level accounts cannot be impersonated.',
        code: 'impersonation_target_not_allowed',
      });
    }

    const target = await this.loadUser(input.userId);
    if (!target) {
      throw new NotFoundException({
        title: 'Not Found',
        detail: 'The target user was not found.',
        code: 'impersonation_target_not_found',
      });
    }
    if (target.isPlatformAdmin) {
      throw new ForbiddenException({
        title: 'Forbidden',
        detail: 'Platform administrators cannot be impersonated.',
        code: 'impersonation_target_not_allowed',
      });
    }
    if (requiresGuardianConsent(target.dateOfBirth, target.guardianConsentAt)) {
      throw new ForbiddenException({
        title: 'Forbidden',
        detail:
          'This account belongs to a user under 18 without guardian consent and cannot be impersonated.',
        code: 'guardian_consent_required',
      });
    }

    const institutionRows = await this.db.withContext(input.institutionId, claims.sub, (tx) =>
      tx
        .select({
          id: institutions.id,
          name: institutions.name,
          slug: institutions.slug,
          timezone: institutions.timezone,
        })
        .from(institutions)
        .where(eq(institutions.id, input.institutionId))
        .limit(1),
    );
    const institution = institutionRows[0];
    if (!institution) {
      throw new NotFoundException({
        title: 'Not Found',
        detail: 'Institution not found.',
        code: 'institution_not_found',
      });
    }

    const subject = await this.permissions.getSubject(input.userId, input.institutionId);
    if (!subject) {
      throw new ForbiddenException({
        title: 'Forbidden',
        detail: 'The target user has no active membership in this institution.',
        code: 'impersonation_target_not_found',
      });
    }

    const startedAt = new Date();
    const expiresAt = new Date(startedAt.getTime() + IMPERSONATION_TTL_SECONDS * 1000);
    const sessionId = randomUUID();

    await this.db.withContext(input.institutionId, claims.sub, async (tx) => {
      await tx.insert(impersonationSessions).values({
        id: sessionId,
        institutionId: input.institutionId,
        impersonatorUserId: claims.sub,
        targetUserId: input.userId,
        reason: input.reason,
        startedAt,
        expiresAt,
        ip: meta.ip ?? null,
        userAgent: meta.userAgent?.slice(0, 512) ?? null,
      });
      await this.audit.record(
        {
          institutionId: input.institutionId,
          actorUserId: claims.sub,
          impersonatedUserId: input.userId,
          action: 'impersonation.started',
          entityType: 'impersonation_session',
          entityId: sessionId,
          metadata: {
            reason: input.reason,
            targetRole: subject.role,
            targetUserId: input.userId,
            impersonatorUserId: claims.sub,
            startedAt: startedAt.toISOString(),
            expiresAt: expiresAt.toISOString(),
          },
          ip: meta.ip ?? null,
          userAgent: meta.userAgent ?? null,
        },
        tx,
      );
    });

    const accessToken = this.tokens.signAccessToken({
      userId: input.userId,
      institutionId: input.institutionId,
      role: subject.role,
      scopes: subject.scopes,
      impersonator: { sub: claims.sub },
      impersonationSessionId: sessionId,
      expiresInSeconds: IMPERSONATION_TTL_SECONDS,
    });

    return {
      accessToken,
      tokenType: 'Bearer',
      expiresIn: IMPERSONATION_TTL_SECONDS,
      expiresAt: expiresAt.toISOString(),
      sessionId,
      impersonation: {
        sessionId,
        reason: input.reason,
        startedAt: startedAt.toISOString(),
        expiresAt: expiresAt.toISOString(),
        impersonator: {
          id: actor.id,
          fullName: actor.fullName,
          email: actor.email,
        },
        impersonatedUser: toPublicUser(target, startedAt),
      },
      institution,
      role: subject.role,
      scopes: subject.scopes,
    };
  }

  async end(
    claims: TokenClaims,
    input: EndImpersonationInput,
    meta: ClientMeta,
  ): Promise<ImpersonationEndResult> {
    let actorId: string;
    let sessionId: string;
    let institutionId: string;
    let endedBy: 'impersonation_token' | 'admin_token';

    if (claims.impersonator && claims.impersonationSessionId && claims.inst) {
      actorId = claims.impersonator.sub;
      sessionId = claims.impersonationSessionId;
      institutionId = claims.inst;
      endedBy = 'impersonation_token';
    } else {
      if (claims.impersonator || claims.impersonationSessionId) {
        throw new ForbiddenException({
          title: 'Forbidden',
          detail: 'Malformed impersonation token.',
          code: 'impersonation_inactive',
        });
      }
      actorId = claims.sub;
      const actor = await this.loadUser(actorId);
      if (!actor?.isPlatformAdmin) {
        throw new ForbiddenException({
          title: 'Forbidden',
          detail: 'Only platform super admins can end impersonation sessions.',
          code: 'platform_admin_required',
        });
      }
      if (!input.sessionId || !input.institutionId) {
        throw new BadRequestException({
          title: 'Bad Request',
          detail:
            'sessionId and institutionId are required when ending a session with a platform admin token.',
          code: 'impersonation_session_required',
        });
      }
      sessionId = input.sessionId;
      institutionId = input.institutionId;
      endedBy = 'admin_token';
    }

    const result = await this.db.withContext(institutionId, actorId, async (tx) => {
      const rows = await tx
        .select()
        .from(impersonationSessions)
        .where(eq(impersonationSessions.id, sessionId))
        .limit(1);
      const session = rows[0];
      if (
        !session ||
        session.institutionId !== institutionId ||
        session.impersonatorUserId !== actorId ||
        (endedBy === 'impersonation_token' && session.targetUserId !== claims.sub)
      ) {
        throw new NotFoundException({
          title: 'Not Found',
          detail: 'Impersonation session not found.',
          code: 'impersonation_session_not_found',
        });
      }

      if (session.endedAt) {
        return { endedAt: session.endedAt, alreadyEnded: true };
      }

      const endedAt = new Date();
      await tx
        .update(impersonationSessions)
        .set({ endedAt })
        .where(eq(impersonationSessions.id, sessionId));
      await this.audit.record(
        {
          institutionId,
          actorUserId: actorId,
          impersonatedUserId: session.targetUserId,
          action: 'impersonation.ended',
          entityType: 'impersonation_session',
          entityId: sessionId,
          metadata: {
            reason: session.reason,
            startedAt: session.startedAt.toISOString(),
            expiresAt: session.expiresAt.toISOString(),
            endedAt: endedAt.toISOString(),
            durationSeconds: Math.max(
              0,
              Math.round((endedAt.getTime() - session.startedAt.getTime()) / 1000),
            ),
            endedBy,
            targetUserId: session.targetUserId,
            impersonatorUserId: actorId,
          },
          ip: meta.ip ?? null,
          userAgent: meta.userAgent ?? null,
        },
        tx,
      );
      return { endedAt, alreadyEnded: false };
    });

    return {
      ended: true,
      alreadyEnded: result.alreadyEnded,
      sessionId,
      endedAt: result.endedAt.toISOString(),
    };
  }

  /** Reads a user row with only the user's own RLS context (self-visible). */
  private async loadUser(userId: string): Promise<InternalUser | null> {
    const rows = await this.db.withContext(undefined, userId, (tx) =>
      tx
        .select({
          id: users.id,
          email: users.email,
          phone: users.phone,
          fullName: users.fullName,
          dateOfBirth: users.dateOfBirth,
          guardianConsentAt: users.guardianConsentAt,
          isPlatformAdmin: users.isPlatformAdmin,
        })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1),
    );
    const row = rows[0];
    if (!row) return null;
    return {
      ...row,
      dateOfBirth: row.dateOfBirth ?? null,
      guardianConsentAt: row.guardianConsentAt ?? null,
    };
  }
}

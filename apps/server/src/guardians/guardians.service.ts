import { randomInt } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  guardianInvites,
  guardianLinks,
  memberships,
  roles,
  studentLinkCodes,
  users,
} from '@learnloop/db';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { CryptoService } from '../auth/crypto.service';
import type { Env } from '../config/env';
import { isUniqueViolation } from '../common/pg-errors';
import { DatabaseService } from '../database/database.service';
import { PermissionsService } from '../permissions/permissions.service';
import { PolicyService } from '../permissions/policy.service';
import { RateLimitService } from '../redis/rate-limit.service';
import type {
  AcceptGuardianInviteInput,
  CreateGuardianInviteInput,
  CreateLinkCodeInput,
} from './guardians.schemas';

const LINK_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const GUARDIAN_INVITE_TTL_DAYS = 7;

export interface LinkedResult {
  linked: true;
  institution: { id: string; name: string; slug: string };
  student: { id: string; fullName: string };
  linkId: string;
}

/** Normalizes user-typed link codes: uppercase, no dashes/spaces. */
export function normalizeLinkCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function generateLinkCode(): string {
  let code = '';
  for (let i = 0; i < 8; i += 1) {
    code += LINK_CODE_ALPHABET[randomInt(0, LINK_CODE_ALPHABET.length)];
  }
  return code;
}

export function displayLinkCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

function parseJsonbResult(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  if (raw && typeof raw === 'object') return raw as Record<string, unknown>;
  return {};
}

@Injectable()
export class GuardiansService {
  private readonly devCodes: boolean;

  constructor(
    private readonly db: DatabaseService,
    private readonly crypto: CryptoService,
    private readonly rateLimit: RateLimitService,
    private readonly permissions: PermissionsService,
    private readonly policy: PolicyService,
    config: ConfigService<Env, true>,
  ) {
    this.devCodes = config.get('NODE_ENV', { infer: true }) !== 'production';
  }

  // --- Per-student link code (FR-1.6) ------------------------------------------------

  async createLinkCode(
    actorId: string,
    institutionId: string,
    input: CreateLinkCodeInput,
  ) {
    const subject = await this.permissions.getSubject(actorId, institutionId);
    if (!subject) {
      throw new ForbiddenException({
        title: 'Forbidden',
        detail: 'You do not have an active membership in this institution.',
        code: 'permission_denied',
      });
    }
    const target = input.studentUserId ?? actorId;
    if (target === actorId) {
      if (subject.role !== 'student') {
        throw new ForbiddenException({
          title: 'Forbidden',
          detail: 'Only students can generate their own guardian link code.',
          code: 'permission_denied',
        });
      }
    } else {
      const decision = await this.policy.evaluate(
        subject,
        'user:invite',
        { type: 'student', studentUserId: target },
        new Date(),
      );
      if (!decision.allowed) {
        throw new ForbiddenException({
          title: 'Forbidden',
          detail:
            'You need permission to manage guardian links for this student (owner/admin, or a teacher of the student’s section).',
          code: 'permission_denied',
        });
      }
    }

    const membership = await this.db.withContext(institutionId, actorId, (tx) =>
      tx
        .select({ status: memberships.status, roleKey: roles.key })
        .from(memberships)
        .innerJoin(roles, eq(roles.id, memberships.roleId))
        .where(
          and(eq(memberships.institutionId, institutionId), eq(memberships.userId, target)),
        )
        .limit(1),
    );
    const row = membership[0];
    if (!row || row.status !== 'active' || row.roleKey !== 'student') {
      if (target === actorId) {
        throw new ForbiddenException({
          title: 'Forbidden',
          detail: 'Only students can generate their own guardian link code.',
          code: 'permission_denied',
        });
      }
      throw new NotFoundException('Student not found in this institution');
    }

    const expiresAt = new Date(Date.now() + input.expiresInHours * 3_600_000);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const rawCode = generateLinkCode();
      const codeHash = this.crypto.hashGuardianLinkCode(rawCode);
      try {
        await this.db.withContext(institutionId, actorId, (tx) =>
          tx
            .insert(studentLinkCodes)
            .values({
              institutionId,
              studentUserId: target,
              codeHash,
              expiresAt,
              createdByUserId: actorId,
            })
            .onConflictDoUpdate({
              target: studentLinkCodes.studentUserId,
              set: {
                codeHash,
                expiresAt,
                createdByUserId: actorId,
                rotatedAt: new Date(),
              },
            }),
        );
        return {
          code: displayLinkCode(rawCode),
          expiresAt: expiresAt.toISOString(),
          studentUserId: target,
        };
      } catch (error) {
        if (isUniqueViolation(error)) continue; // hash collision: regenerate
        throw error;
      }
    }
    throw new Error('Could not generate a unique guardian link code');
  }

  /** Any authenticated user redeems a code shared by a student (or staff). */
  async redeemLinkCode(
    guardianUserId: string,
    rawCode: string,
    ip: string | undefined,
  ): Promise<LinkedResult> {
    await this.rateLimit.assert(`guardian:link:user:${guardianUserId}`, 10, 900);
    await this.rateLimit.assert(`guardian:link:ip:${ip ?? 'unknown'}`, 30, 900);

    const code = normalizeLinkCode(rawCode);
    if (!/^[A-Z0-9]{8}$/.test(code)) {
      throw new BadRequestException('Link code is invalid or expired.');
    }
    const codeHash = this.crypto.hashGuardianLinkCode(code);
    const result = await this.db.withContext(undefined, guardianUserId, async (tx) => {
      const query = await tx.execute(
        sql`select guardian_redeem_student_code(${codeHash}) as result`,
      );
      return parseJsonbResult((query.rows[0] as { result?: unknown } | undefined)?.result);
    });

    const status = result.status;
    if (status === 'ok') {
      return {
        linked: true,
        institution: {
          id: String(result.institution_id),
          name: String(result.institution_name),
          slug: String(result.institution_slug),
        },
        student: {
          id: String(result.student_user_id),
          fullName: String(result.student_name),
        },
        linkId: String(result.link_id),
      };
    }
    if (status === 'membership_inactive') {
      throw new ForbiddenException({
        title: 'Forbidden',
        detail: 'Your membership in this institution is not active.',
        code: 'membership_inactive',
      });
    }
    if (status === 'self') {
      throw new BadRequestException('You cannot link your own student account.');
    }
    throw new BadRequestException('Link code is invalid or expired.');
  }

  // --- SMS invite (FR-1.6) -------------------------------------------------------------

  async createInvite(
    actorId: string,
    institutionId: string,
    input: CreateGuardianInviteInput,
  ) {
    await this.rateLimit.assert(`guardian:invite:user:${actorId}`, 30, 3600);

    const membership = await this.db.withContext(institutionId, actorId, (tx) =>
      tx
        .select({ status: memberships.status, roleKey: roles.key })
        .from(memberships)
        .innerJoin(roles, eq(roles.id, memberships.roleId))
        .where(
          and(
            eq(memberships.institutionId, institutionId),
            eq(memberships.userId, input.studentUserId),
          ),
        )
        .limit(1),
    );
    const row = membership[0];
    if (!row || row.status !== 'active' || row.roleKey !== 'student') {
      throw new NotFoundException('Student not found in this institution');
    }

    const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
    const codeHash = this.crypto.hashOneTimeCode(
      input.guardianPhone,
      'guardian_link',
      code,
    );
    const expiresAt = new Date(Date.now() + GUARDIAN_INVITE_TTL_DAYS * 86_400_000);

    const inviteId = await this.db.withContext(institutionId, actorId, async (tx) => {
      const linked = await tx
        .select({ id: guardianLinks.id })
        .from(guardianLinks)
        .innerJoin(users, eq(users.id, guardianLinks.guardianUserId))
        .where(
          and(
            eq(guardianLinks.institutionId, institutionId),
            eq(guardianLinks.studentUserId, input.studentUserId),
            eq(users.phone, input.guardianPhone),
            eq(guardianLinks.status, 'active'),
          ),
        )
        .limit(1);
      if (linked[0]) {
        throw new ConflictException('This guardian is already linked to the student');
      }

      const pending = await tx
        .select({ id: guardianInvites.id })
        .from(guardianInvites)
        .where(
          and(
            eq(guardianInvites.institutionId, institutionId),
            eq(guardianInvites.studentUserId, input.studentUserId),
            eq(guardianInvites.guardianPhone, input.guardianPhone),
            isNull(guardianInvites.acceptedAt),
          ),
        )
        .limit(1);
      if (pending[0]) {
        await tx
          .update(guardianInvites)
          .set({ codeHash, expiresAt })
          .where(eq(guardianInvites.id, pending[0].id));
        return pending[0].id;
      }
      const [created] = await tx
        .insert(guardianInvites)
        .values({
          institutionId,
          studentUserId: input.studentUserId,
          guardianPhone: input.guardianPhone,
          codeHash,
          expiresAt,
          createdByUserId: actorId,
        })
        .returning({ id: guardianInvites.id });
      return created.id;
    });

    return {
      inviteId,
      studentUserId: input.studentUserId,
      guardianPhone: input.guardianPhone,
      expiresAt: expiresAt.toISOString(),
      ...(this.devCodes ? { devCode: code } : {}),
    };
  }

  /** Accept an SMS invite: the signed-in guardian's phone must match the invite. */
  async acceptInvite(
    guardianUserId: string,
    input: AcceptGuardianInviteInput,
    ip: string | undefined,
  ): Promise<LinkedResult & { inviteId: string }> {
    await this.rateLimit.assert(`guardian:accept:user:${guardianUserId}`, 10, 900);
    await this.rateLimit.assert(`guardian:accept:ip:${ip ?? 'unknown'}`, 30, 900);

    const codeHash = this.crypto.hashOneTimeCode(
      input.guardianPhone,
      'guardian_link',
      input.code,
    );
    const result = await this.db.withContext(undefined, guardianUserId, async (tx) => {
      const query = await tx.execute(
        sql`select guardian_accept_invite(${input.guardianPhone}, ${codeHash}) as result`,
      );
      return parseJsonbResult((query.rows[0] as { result?: unknown } | undefined)?.result);
    });

    const status = result.status;
    if (status === 'ok') {
      return {
        linked: true,
        inviteId: String(result.invite_id),
        institution: {
          id: String(result.institution_id),
          name: String(result.institution_name),
          slug: String(result.institution_slug),
        },
        student: {
          id: String(result.student_user_id),
          fullName: String(result.student_name),
        },
        linkId: String(result.link_id),
      };
    }
    if (status === 'already_accepted') {
      throw new ConflictException('This invitation has already been accepted.');
    }
    if (status === 'phone_mismatch') {
      throw new ForbiddenException({
        title: 'Forbidden',
        detail: 'Your account phone number does not match the invited phone number.',
        code: 'phone_mismatch',
      });
    }
    if (status === 'membership_inactive') {
      throw new ForbiddenException({
        title: 'Forbidden',
        detail: 'Your membership in this institution is not active.',
        code: 'membership_inactive',
      });
    }
    if (status === 'self') {
      throw new BadRequestException('You cannot accept your own invitation.');
    }
    throw new BadRequestException('Invitation is invalid or has expired.');
  }

  // --- Parent portal reads (FR-1.6 child switcher) ---------------------------------------

  async listChildren(guardianUserId: string, institutionId: string) {
    return this.db.withContext(institutionId, guardianUserId, async (tx) => {
      const rows = await tx
        .select({
          linkId: guardianLinks.id,
          studentUserId: users.id,
          fullName: users.fullName,
          relationship: guardianLinks.relationship,
          status: guardianLinks.status,
          linkedAt: guardianLinks.createdAt,
        })
        .from(guardianLinks)
        .innerJoin(users, eq(users.id, guardianLinks.studentUserId))
        .where(
          and(
            eq(guardianLinks.institutionId, institutionId),
            eq(guardianLinks.guardianUserId, guardianUserId),
            eq(guardianLinks.status, 'active'),
          ),
        )
        .orderBy(users.fullName);
      return { children: rows };
    });
  }

  async listLinks(institutionId: string) {
    return this.db.withContext(institutionId, undefined, async (tx) => {
      const result = await tx.execute(sql`
        select gl.id as link_id,
               gl.relationship,
               gl.status,
               gl.created_at,
               s.id as student_user_id,
               s.full_name as student_name,
               g.id as guardian_user_id,
               g.full_name as guardian_name,
               g.phone as guardian_phone
        from guardian_links gl
        join users s on s.id = gl.student_user_id
        join users g on g.id = gl.guardian_user_id
        where gl.institution_id = ${institutionId}
          and gl.status = 'active'
        order by s.full_name, g.full_name
      `);
      return {
        links: result.rows.map((row) => {
          const record = row as Record<string, unknown>;
          return {
            linkId: String(record.link_id),
            relationship: String(record.relationship),
            status: String(record.status),
            createdAt: record.created_at,
            student: { id: String(record.student_user_id), fullName: String(record.student_name) },
            guardian: {
              id: String(record.guardian_user_id),
              fullName: String(record.guardian_name),
              phone: record.guardian_phone === null ? null : String(record.guardian_phone),
            },
          };
        }),
      };
    });
  }
}

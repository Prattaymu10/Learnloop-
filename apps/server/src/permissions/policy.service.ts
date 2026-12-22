import { Injectable } from '@nestjs/common';
import {
  enrollments,
  exams,
  guardianLinks,
  sectionStaff,
  sections,
} from '@learnloop/db';
import { and, eq, gt, inArray, lte } from 'drizzle-orm';
import { DatabaseService } from '../database/database.service';
import { evaluatePolicy } from './policy.rules';
import {
  EMPTY_POLICY_FACTS,
  type PolicyAction,
  type PolicyDecision,
  type PolicyFacts,
  type PolicyResource,
  type PolicySubject,
} from './policy.types';

const SECTION_STAFF_ROLES = new Set(['teacher', 'ta']);

/**
 * ABAC policy evaluation (FR-1.8).
 *
 * `can(user, action, resource, now)` / `evaluate(...)` first checks the
 * permission grant from `user.scopes`, then the membership branch scope, then
 * loads only the relationship facts the granted access scope needs:
 *  - section and TA assignment (`section_staff`)
 *  - active enrollment (`enrollments`)
 *  - active guardian link (`guardian_links`)
 *  - time rules: grade publication, exam window, active exam locking the tutor
 *
 * Every lookup runs inside `DatabaseService.withContext` so RLS applies.
 */
@Injectable()
export class PolicyService {
  constructor(private readonly db: DatabaseService) {}

  /** FR-1.8 boolean API. */
  async can(
    user: PolicySubject,
    action: PolicyAction,
    resource: PolicyResource,
    now: Date = new Date(),
  ): Promise<boolean> {
    return (await this.evaluate(user, action, resource, now)).allowed;
  }

  async evaluate(
    user: PolicySubject,
    action: PolicyAction,
    resource: PolicyResource,
    now: Date = new Date(),
  ): Promise<PolicyDecision> {
    if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
      throw new Error('PolicyService requires a valid Date for `now`');
    }
    const scope = user.scopes[action];
    if (!scope) return { allowed: false, reason: 'permission_missing' };

    const facts: PolicyFacts = { ...EMPTY_POLICY_FACTS };
    facts.branchAllowed = await this.branchAllowed(user, resource);
    if (!facts.branchAllowed) {
      return { allowed: false, reason: 'branch_scope', scope };
    }

    const sectionId = 'sectionId' in resource ? resource.sectionId : undefined;
    const targetUserId = 'studentUserId' in resource ? resource.studentUserId : undefined;

    switch (scope) {
      case 'own_sections':
        if (sectionId) {
          facts.isSectionTeacher = await this.isSectionStaff(user, sectionId, 'teacher');
        }
        break;
      case 'assigned':
        if (sectionId) {
          facts.isSectionTa = await this.isSectionStaff(user, sectionId, 'ta');
        }
        break;
      case 'enrolled':
        if (sectionId && (targetUserId ?? user.userId) === user.userId) {
          facts.isEnrolled = await this.isEnrolled(user, sectionId, user.userId);
        }
        break;
      case 'enrolled_in_window':
        if (sectionId && (targetUserId ?? user.userId) === user.userId) {
          facts.isEnrolled = await this.isEnrolled(user, sectionId, user.userId);
        }
        break;
      case 'enrolled_not_in_exam':
        if (sectionId && (targetUserId ?? user.userId) === user.userId) {
          facts.isEnrolled = await this.isEnrolled(user, sectionId, user.userId);
          if (facts.isEnrolled) {
            facts.hasActiveExam = await this.hasActiveExam(user, now);
          }
        }
        break;
      case 'child':
      case 'child_published':
        if (targetUserId) {
          facts.isGuardian = await this.isGuardian(user, targetUserId);
        }
        break;
      case 'self_qr':
        if (sectionId && (targetUserId ?? user.userId) === user.userId) {
          facts.isEnrolled = await this.isEnrolled(user, sectionId, user.userId);
        }
        break;
      case 'students_own_sections':
        if (targetUserId) {
          facts.isStudentInTeachersSection = await this.isStudentInTeachersSection(
            user,
            targetUserId,
            sectionId,
          );
        }
        break;
      default:
        // `all`, `own`, `own_published` and unknown scopes need no DB facts.
        break;
    }

    return evaluatePolicy(scope, user, action, resource, now, facts);
  }

  private async branchAllowed(
    user: PolicySubject,
    resource: PolicyResource,
  ): Promise<boolean> {
    if (user.branchScope === null) return true;
    if (user.branchScope.length === 0) return false;

    if ('branchId' in resource && typeof resource.branchId === 'string') {
      return user.branchScope.includes(resource.branchId);
    }
    if ('sectionId' in resource && typeof resource.sectionId === 'string') {
      const branchId = await this.sectionBranchId(user, resource.sectionId);
      return typeof branchId === 'string' && user.branchScope.includes(branchId);
    }
    if ('studentUserId' in resource) {
      return this.isStudentInBranchScope(user, resource.studentUserId);
    }
    return false;
  }

  /**
   * Branch-scoped staff acting on a student (guardian link-code/invite, fee or
   * attendance resource without a section id): allow when the student has an
   * active enrollment in a section belonging to the membership's branch scope.
   */
  private async isStudentInBranchScope(
    user: PolicySubject,
    studentUserId: string,
  ): Promise<boolean> {
    if (user.branchScope === null) return true;
    if (user.branchScope.length === 0) return false;
    const rows = await this.db.withContext(user.institutionId, user.userId, (tx) =>
      tx
        .select({ id: enrollments.id })
        .from(enrollments)
        .innerJoin(sections, eq(sections.id, enrollments.sectionId))
        .where(
          and(
            eq(enrollments.studentUserId, studentUserId),
            eq(enrollments.status, 'active'),
            inArray(sections.branchId, user.branchScope as string[]),
          ),
        )
        .limit(1),
    );
    return rows.length > 0;
  }

  private async sectionBranchId(
    user: PolicySubject,
    sectionId: string,
  ): Promise<string | null | undefined> {
    const rows = await this.db.withContext(user.institutionId, user.userId, (tx) =>
      tx
        .select({ branchId: sections.branchId })
        .from(sections)
        .where(eq(sections.id, sectionId))
        .limit(1),
    );
    return rows[0]?.branchId;
  }

  private async isSectionStaff(
    user: PolicySubject,
    sectionId: string,
    role: 'teacher' | 'ta',
  ): Promise<boolean> {
    if (!SECTION_STAFF_ROLES.has(role)) return false;
    const rows = await this.db.withContext(user.institutionId, user.userId, (tx) =>
      tx
        .select({ id: sectionStaff.id })
        .from(sectionStaff)
        .where(
          and(
            eq(sectionStaff.sectionId, sectionId),
            eq(sectionStaff.userId, user.userId),
            eq(sectionStaff.role, role),
          ),
        )
        .limit(1),
    );
    return rows.length > 0;
  }

  private async isEnrolled(
    user: PolicySubject,
    sectionId: string,
    studentUserId: string,
  ): Promise<boolean> {
    const rows = await this.db.withContext(user.institutionId, user.userId, (tx) =>
      tx
        .select({ id: enrollments.id })
        .from(enrollments)
        .where(
          and(
            eq(enrollments.sectionId, sectionId),
            eq(enrollments.studentUserId, studentUserId),
            eq(enrollments.status, 'active'),
          ),
        )
        .limit(1),
    );
    return rows.length > 0;
  }

  private async isGuardian(user: PolicySubject, studentUserId: string): Promise<boolean> {
    const rows = await this.db.withContext(user.institutionId, user.userId, (tx) =>
      tx
        .select({ id: guardianLinks.id })
        .from(guardianLinks)
        .where(
          and(
            eq(guardianLinks.guardianUserId, user.userId),
            eq(guardianLinks.studentUserId, studentUserId),
            eq(guardianLinks.status, 'active'),
          ),
        )
        .limit(1),
    );
    return rows.length > 0;
  }

  private async isStudentInTeachersSection(
    user: PolicySubject,
    studentUserId: string,
    sectionId: string | undefined,
  ): Promise<boolean> {
    const rows = await this.db.withContext(user.institutionId, user.userId, (tx) =>
      tx
        .select({ id: enrollments.id })
        .from(enrollments)
        .innerJoin(
          sectionStaff,
          and(
            eq(sectionStaff.sectionId, enrollments.sectionId),
            eq(sectionStaff.userId, user.userId),
            eq(sectionStaff.role, 'teacher'),
          ),
        )
        .innerJoin(sections, eq(sections.id, enrollments.sectionId))
        .where(
          and(
            eq(enrollments.studentUserId, studentUserId),
            eq(enrollments.status, 'active'),
            sectionId ? eq(enrollments.sectionId, sectionId) : undefined,
            user.branchScope === null
              ? undefined
              : inArray(sections.branchId, user.branchScope),
          ),
        )
        .limit(1),
    );
    return rows.length > 0;
  }

  private async hasActiveExam(user: PolicySubject, now: Date): Promise<boolean> {
    const rows = await this.db.withContext(user.institutionId, user.userId, (tx) =>
      tx
        .select({ id: exams.id })
        .from(exams)
        .innerJoin(enrollments, eq(enrollments.sectionId, exams.sectionId))
        .where(
          and(
            eq(enrollments.studentUserId, user.userId),
            eq(enrollments.status, 'active'),
            lte(exams.startsAt, now),
            gt(exams.endsAt, now),
          ),
        )
        .limit(1),
    );
    return rows.length > 0;
  }
}

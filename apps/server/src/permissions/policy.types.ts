import type { AccessSubject, AccessScope, Permission } from '@learnloop/shared';

/** Actions are the stable permission keys (FR-1.8). */
export type PolicyAction = Permission;

export type PolicyResource =
  | { type: 'institution'; branchId?: string | null }
  | { type: 'section'; sectionId: string; branchId?: string | null }
  | { type: 'assignment'; sectionId: string; assignmentId?: string; branchId?: string | null }
  | {
      type: 'grade';
      sectionId: string;
      studentUserId: string;
      publishedAt?: Date | string | null;
      branchId?: string | null;
    }
  | {
      type: 'exam';
      examId?: string;
      sectionId: string;
      opensAt?: Date | string | null;
      closesAt?: Date | string | null;
      branchId?: string | null;
    }
  | { type: 'tutor'; sectionId: string; branchId?: string | null }
  | {
      type: 'student';
      studentUserId: string;
      sectionId?: string;
      branchId?: string | null;
    }
  | {
      type: 'attendance';
      studentUserId: string;
      sectionId?: string;
      branchId?: string | null;
    }
  | { type: 'fee'; studentUserId: string; branchId?: string | null };

/** Relationship facts loaded by `PolicyService` (or supplied by unit tests). */
export interface PolicyFacts {
  branchAllowed: boolean;
  isSectionTeacher: boolean;
  isSectionTa: boolean;
  isEnrolled: boolean;
  isGuardian: boolean;
  isStudentInTeachersSection: boolean;
  hasActiveExam: boolean;
}

export const EMPTY_POLICY_FACTS: PolicyFacts = {
  branchAllowed: true,
  isSectionTeacher: false,
  isSectionTa: false,
  isEnrolled: false,
  isGuardian: false,
  isStudentInTeachersSection: false,
  hasActiveExam: false,
};

export type PolicyReason =
  | 'allowed'
  | 'permission_missing'
  | 'branch_scope'
  | 'section_not_assigned'
  | 'not_enrolled'
  | 'guardian_link_missing'
  | 'not_published'
  | 'exam_window_closed'
  | 'tutor_locked_exam'
  | 'self_only'
  | 'invalid_resource'
  | 'unknown_scope';

export interface PolicyDecision {
  allowed: boolean;
  reason: PolicyReason;
  scope?: AccessScope | string;
}

export interface PolicySubject extends AccessSubject {
  role: string;
}

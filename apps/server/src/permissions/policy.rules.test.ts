import { describe, expect, it } from 'vitest';
import { evaluatePolicy } from './policy.rules';
import {
  EMPTY_POLICY_FACTS,
  type PolicyAction,
  type PolicyFacts,
  type PolicyResource,
  type PolicySubject,
} from './policy.types';

const NOW = new Date('2026-06-01T10:00:00.000Z');
const SELF = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const SECTION = '33333333-3333-4333-8333-333333333333';

function subject(role: string, scopes: Record<string, string>): PolicySubject {
  return {
    userId: SELF,
    institutionId: '44444444-4444-4444-8444-444444444444',
    role,
    scopes,
    branchScope: null,
  };
}

function facts(partial: Partial<PolicyFacts> = {}): PolicyFacts {
  return { ...EMPTY_POLICY_FACTS, ...partial };
}

function decide(
  scope: string | undefined,
  action: PolicyAction,
  resource: PolicyResource,
  partialFacts: Partial<PolicyFacts> = {},
  now = NOW,
) {
  const user = subject('test-role', scope ? { [action]: scope } : {});
  return evaluatePolicy(scope, user, action, resource, now, facts(partialFacts));
}

const sectionResource: PolicyResource = { type: 'section', sectionId: SECTION };
const institutionResource: PolicyResource = { type: 'institution' };

describe('evaluatePolicy - permission and branch gating', () => {
  it('denies when the permission is not granted', () => {
    expect(decide(undefined, 'submission:grade', sectionResource)).toEqual({
      allowed: false,
      reason: 'permission_missing',
    });
  });

  it('denies every scope when the resource is outside the membership branch scope', () => {
    for (const scope of ['all', 'own_sections', 'enrolled', 'child']) {
      const decision = decide(scope, 'content:view', sectionResource, {
        branchAllowed: false,
        isSectionTeacher: true,
        isEnrolled: true,
        isGuardian: true,
      });
      expect(decision.allowed).toBe(false);
      expect(decision.reason).toBe('branch_scope');
    }
  });

  it('denies an unknown scope even with all facts true', () => {
    const decision = decide('made_up_scope', 'content:view', sectionResource, {
      isSectionTeacher: true,
      isSectionTa: true,
      isEnrolled: true,
      isGuardian: true,
    });
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toBe('unknown_scope');
  });

  it('allows scope=all across resource types', () => {
    expect(decide('all', 'course:manage', institutionResource).allowed).toBe(true);
    expect(decide('all', 'grade:view', { type: 'grade', sectionId: SECTION, studentUserId: OTHER }).allowed).toBe(true);
  });
});

describe('evaluatePolicy - staff scopes (own_sections / assigned)', () => {
  const cases: Array<{
    label: string;
    scope: 'own_sections' | 'assigned';
    resource: PolicyResource;
    facts: Partial<PolicyFacts>;
    allowed: boolean;
    reason: string;
  }> = [
    {
      label: 'teacher owns the section',
      scope: 'own_sections',
      resource: sectionResource,
      facts: { isSectionTeacher: true },
      allowed: true,
      reason: 'allowed',
    },
    {
      label: 'teacher is not assigned to the section',
      scope: 'own_sections',
      resource: sectionResource,
      facts: { isSectionTeacher: false, isSectionTa: true },
      allowed: false,
      reason: 'section_not_assigned',
    },
    {
      label: 'teacher scope on an institution-level resource has no section',
      scope: 'own_sections',
      resource: institutionResource,
      facts: { isSectionTeacher: true },
      allowed: false,
      reason: 'invalid_resource',
    },
    {
      label: 'TA is assigned to the section',
      scope: 'assigned',
      resource: sectionResource,
      facts: { isSectionTa: true },
      allowed: true,
      reason: 'allowed',
    },
    {
      label: 'TA is not assigned (even if teacher elsewhere)',
      scope: 'assigned',
      resource: sectionResource,
      facts: { isSectionTa: false, isSectionTeacher: true },
      allowed: false,
      reason: 'section_not_assigned',
    },
  ];

  it.each(cases)('$label', ({ scope, resource, facts: f, allowed, reason }) => {
    const decision = decide(scope, 'submission:grade', resource, f);
    expect(decision).toMatchObject({ allowed, reason, scope });
  });
});

describe('evaluatePolicy - student scopes and time rules', () => {
  const exam = (opensAt: Date, closesAt: Date): PolicyResource => ({
    type: 'exam',
    sectionId: SECTION,
    opensAt,
    closesAt,
  });
  const grade = (
    studentUserId: string,
    publishedAt: Date | null,
  ): PolicyResource => ({
    type: 'grade',
    sectionId: SECTION,
    studentUserId,
    publishedAt,
  });
  const tutor: PolicyResource = { type: 'tutor', sectionId: SECTION };

  it('enrolled scope: requires enrollment and target self', () => {
    expect(decide('enrolled', 'content:view', sectionResource, { isEnrolled: true }).allowed).toBe(true);
    expect(decide('enrolled', 'content:view', sectionResource, { isEnrolled: false })).toMatchObject({
      allowed: false,
      reason: 'not_enrolled',
    });
    expect(
      decide('enrolled', 'submission:create', { type: 'student', studentUserId: OTHER, sectionId: SECTION }, { isEnrolled: true }),
    ).toMatchObject({ allowed: false, reason: 'not_enrolled' });
  });

  it.each([
    ['before the exam opens', new Date(NOW.getTime() - 1), false, 'exam_window_closed'],
    ['exactly at the opening instant', NOW, true, 'allowed'],
    ['inside the exam window', new Date(NOW.getTime() + 30 * 60_000), true, 'allowed'],
    ['exactly at the closing instant (half-open window)', new Date(NOW.getTime() + 60 * 60_000), false, 'exam_window_closed'],
    ['after the exam closes', new Date(NOW.getTime() + 60 * 60_000 + 1), false, 'exam_window_closed'],
  ])('enrolled_in_window: %s', (_label, now, allowed, reason) => {
    const resource = exam(NOW, new Date(NOW.getTime() + 60 * 60_000));
    const decision = decide('enrolled_in_window', 'exam:take', resource, { isEnrolled: true }, now);
    expect(decision).toMatchObject({ allowed, reason });
  });

  it('enrolled_in_window: denies when not enrolled or window missing', () => {
    const resource = exam(NOW, new Date(NOW.getTime() + 60 * 60_000));
    expect(decide('enrolled_in_window', 'exam:take', resource, { isEnrolled: false })).toMatchObject({
      allowed: false,
      reason: 'not_enrolled',
    });
    expect(decide('enrolled_in_window', 'exam:take', { type: 'exam', sectionId: SECTION }, { isEnrolled: true })).toMatchObject({
      allowed: false,
      reason: 'invalid_resource',
    });
  });

  it('enrolled_not_in_exam: locks the AI tutor while an exam is active', () => {
    expect(decide('enrolled_not_in_exam', 'ai:tutor', tutor, { isEnrolled: true, hasActiveExam: false }).allowed).toBe(true);
    expect(decide('enrolled_not_in_exam', 'ai:tutor', tutor, { isEnrolled: true, hasActiveExam: true })).toMatchObject({
      allowed: false,
      reason: 'tutor_locked_exam',
    });
    expect(decide('enrolled_not_in_exam', 'ai:tutor', tutor, { isEnrolled: false, hasActiveExam: false })).toMatchObject({
      allowed: false,
      reason: 'not_enrolled',
    });
  });

  it('own_published: only published grades for the student themselves', () => {
    const past = new Date(NOW.getTime() - 60_000);
    const future = new Date(NOW.getTime() + 60_000);
    expect(decide('own_published', 'grade:view', grade(SELF, past)).allowed).toBe(true);
    expect(decide('own_published', 'grade:view', grade(SELF, null))).toMatchObject({
      allowed: false,
      reason: 'not_published',
    });
    expect(decide('own_published', 'grade:view', grade(SELF, future))).toMatchObject({
      allowed: false,
      reason: 'not_published',
    });
    expect(decide('own_published', 'grade:view', grade(OTHER, past))).toMatchObject({
      allowed: false,
      reason: 'self_only',
    });
  });

  it('own: self-only for non-grade resources and publication-gated for grades', () => {
    const attendance: PolicyResource = { type: 'attendance', studentUserId: SELF };
    expect(decide('own', 'attendance:view', attendance).allowed).toBe(true);
    expect(decide('own', 'attendance:view', { type: 'attendance', studentUserId: OTHER })).toMatchObject({
      allowed: false,
      reason: 'self_only',
    });
    const past = new Date(NOW.getTime() - 60_000);
    expect(decide('own', 'grade:view', grade(SELF, past)).allowed).toBe(true);
    expect(decide('own', 'grade:view', grade(SELF, null))).toMatchObject({
      allowed: false,
      reason: 'not_published',
    });
  });

  it('self_qr: own enrollment only', () => {
    const attendance: PolicyResource = { type: 'attendance', studentUserId: SELF, sectionId: SECTION };
    expect(decide('self_qr', 'attendance:mark', attendance, { isEnrolled: true }).allowed).toBe(true);
    expect(decide('self_qr', 'attendance:mark', attendance, { isEnrolled: false })).toMatchObject({
      allowed: false,
      reason: 'not_enrolled',
    });
    expect(
      decide('self_qr', 'attendance:mark', { type: 'attendance', studentUserId: OTHER, sectionId: SECTION }, { isEnrolled: true }),
    ).toMatchObject({ allowed: false, reason: 'self_only' });
  });

  it('students_own_sections: teacher may act only on students in their sections', () => {
    const student: PolicyResource = { type: 'student', studentUserId: OTHER };
    expect(decide('students_own_sections', 'user:invite', student, { isStudentInTeachersSection: true }).allowed).toBe(true);
    expect(decide('students_own_sections', 'user:invite', student, { isStudentInTeachersSection: false })).toMatchObject({
      allowed: false,
      reason: 'section_not_assigned',
    });
    expect(decide('students_own_sections', 'user:invite', institutionResource, { isStudentInTeachersSection: true })).toMatchObject({
      allowed: false,
      reason: 'invalid_resource',
    });
  });
});

describe('evaluatePolicy - guardian scopes', () => {
  const grade = (studentUserId: string, publishedAt: Date | null): PolicyResource => ({
    type: 'grade',
    sectionId: SECTION,
    studentUserId,
    publishedAt,
  });
  const attendance: PolicyResource = { type: 'attendance', studentUserId: OTHER };
  const fee: PolicyResource = { type: 'fee', studentUserId: OTHER };

  it('child: requires an active guardian link for the target child', () => {
    expect(decide('child', 'attendance:view', attendance, { isGuardian: true }).allowed).toBe(true);
    expect(decide('child', 'fee:view', fee, { isGuardian: true }).allowed).toBe(true);
    expect(decide('child', 'attendance:view', attendance, { isGuardian: false })).toMatchObject({
      allowed: false,
      reason: 'guardian_link_missing',
    });
    expect(decide('child', 'attendance:view', institutionResource, { isGuardian: true })).toMatchObject({
      allowed: false,
      reason: 'invalid_resource',
    });
  });

  it('child_published: published grades only, linked children only', () => {
    const past = new Date(NOW.getTime() - 60_000);
    const future = new Date(NOW.getTime() + 60_000);
    expect(decide('child_published', 'grade:view', grade(OTHER, past), { isGuardian: true }).allowed).toBe(true);
    expect(decide('child_published', 'grade:view', grade(OTHER, null), { isGuardian: true })).toMatchObject({
      allowed: false,
      reason: 'not_published',
    });
    expect(decide('child_published', 'grade:view', grade(OTHER, future), { isGuardian: true })).toMatchObject({
      allowed: false,
      reason: 'not_published',
    });
    expect(decide('child_published', 'grade:view', grade(OTHER, past), { isGuardian: false })).toMatchObject({
      allowed: false,
      reason: 'guardian_link_missing',
    });
  });

  it('child: grade context still enforces publication time', () => {
    expect(decide('child', 'grade:view', grade(OTHER, null), { isGuardian: true })).toMatchObject({
      allowed: false,
      reason: 'not_published',
    });
    expect(decide('child', 'grade:view', grade(OTHER, new Date(NOW.getTime() - 1)), { isGuardian: true }).allowed).toBe(true);
  });
});

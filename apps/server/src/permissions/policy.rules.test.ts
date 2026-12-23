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

describe('evaluatePolicy - exhaustive scope and branch gate', () => {
  const ALL_SCOPES = [
    'all',
    'own_sections',
    'assigned',
    'enrolled',
    'enrolled_in_window',
    'enrolled_not_in_exam',
    'own',
    'own_published',
    'child',
    'child_published',
    'self_qr',
    'students_own_sections',
    'not_a_real_scope',
  ];

  it.each(ALL_SCOPES)('branchAllowed=false denies %s before its own rule runs', (scope) => {
    const decision = decide(
      scope,
      'grade:view',
      {
        type: 'grade',
        sectionId: SECTION,
        studentUserId: SELF,
        publishedAt: new Date(NOW.getTime() - 1),
      },
      {
        branchAllowed: false,
        isSectionTeacher: true,
        isSectionTa: true,
        isEnrolled: true,
        isGuardian: true,
        isStudentInTeachersSection: true,
        hasActiveExam: false,
      },
    );
    expect(decision).toEqual({ allowed: false, reason: 'branch_scope', scope });
  });

  it('returns permission_missing without a scope (and no scope property)', () => {
    expect(decide(undefined, 'content:view', sectionResource, { isSectionTeacher: true })).toEqual({
      allowed: false,
      reason: 'permission_missing',
    });
  });

  it('rejects an invalid `now` date instead of letting NaN comparisons pass', () => {
    expect(() =>
      decide('all', 'content:view', institutionResource, {}, new Date('not-a-date')),
    ).toThrow(/valid Date/);
    expect(() =>
      decide(
        'enrolled_in_window',
        'exam:take',
        { type: 'exam', sectionId: SECTION, opensAt: NOW, closesAt: NOW },
        { isEnrolled: true },
        new Date(NaN),
      ),
    ).toThrow(/valid Date/);
  });

  it('preserves the scope on allow and deny decisions for every known scope', () => {
    const cases: Array<[string, PolicyResource, Partial<PolicyFacts>]> = [
      ['all', institutionResource, {}],
      ['own_sections', sectionResource, { isSectionTeacher: true }],
      ['assigned', sectionResource, { isSectionTa: true }],
      ['enrolled', sectionResource, { isEnrolled: true }],
      [
        'enrolled_in_window',
        {
          type: 'exam',
          sectionId: SECTION,
          opensAt: new Date(NOW.getTime() - 1),
          closesAt: new Date(NOW.getTime() + 1),
        },
        { isEnrolled: true },
      ],
      ['enrolled_not_in_exam', { type: 'tutor', sectionId: SECTION }, { isEnrolled: true }],
      ['own', { type: 'section', sectionId: SECTION, ownerUserId: SELF } as unknown as PolicyResource, {}],
      [
        'own_published',
        { type: 'grade', sectionId: SECTION, studentUserId: SELF, publishedAt: NOW },
        {},
      ],
      ['child', { type: 'attendance', studentUserId: OTHER }, { isGuardian: true }],
      [
        'child_published',
        { type: 'grade', sectionId: SECTION, studentUserId: OTHER, publishedAt: NOW },
        { isGuardian: true },
      ],
      ['self_qr', { type: 'attendance', sectionId: SECTION, studentUserId: SELF }, { isEnrolled: true }],
      [
        'students_own_sections',
        { type: 'student', studentUserId: OTHER },
        { isStudentInTeachersSection: true },
      ],
      ['not_a_real_scope', institutionResource, {}],
    ];
    for (const [scope, resource, f] of cases) {
      const decision = decide(scope, 'content:view', resource, f);
      expect(decision.scope, scope).toBe(scope);
      expect(decision.allowed, scope).toBe(scope !== 'not_a_real_scope');
    }
  });
});

describe('evaluatePolicy - staff missing section and resource validation', () => {
  it('assigned scope rejects a resource without sectionId', () => {
    expect(
      decide('assigned', 'submission:grade', institutionResource, { isSectionTa: true }),
    ).toEqual({ allowed: false, reason: 'invalid_resource', scope: 'assigned' });
  });

  it('own_sections accepts any resource carrying sectionId (assignment/grade/exam)', () => {
    for (const resource of [
      sectionResource,
      { type: 'assignment', sectionId: SECTION },
      { type: 'grade', sectionId: SECTION, studentUserId: OTHER },
      { type: 'exam', sectionId: SECTION },
    ] as PolicyResource[]) {
      expect(decide('own_sections', 'submission:grade', resource, { isSectionTeacher: true })).toMatchObject({
        allowed: true,
        scope: 'own_sections',
      });
    }
  });
});

describe('evaluatePolicy - enrollment and exam time edge cases', () => {
  it('enrolled scope rejects missing section, other targets and non-enrollment; falls back to subject user id', () => {
    expect(decide('enrolled', 'content:view', institutionResource, { isEnrolled: true })).toMatchObject({
      allowed: false,
      reason: 'invalid_resource',
    });
    expect(
      decide('enrolled', 'submission:create', { type: 'student', studentUserId: OTHER, sectionId: SECTION }, { isEnrolled: true }),
    ).toMatchObject({ allowed: false, reason: 'not_enrolled' });
    expect(decide('enrolled', 'content:view', sectionResource, { isEnrolled: false })).toMatchObject({
      allowed: false,
      reason: 'not_enrolled',
    });
    // No studentUserId on the resource: target defaults to the logged-in student.
    expect(decide('enrolled', 'content:view', sectionResource, { isEnrolled: true })).toMatchObject({
      allowed: true,
    });
  });

  it('enrolled_in_window rejects missing section, other target and non-enrollment before window checks', () => {
    const openExam = {
      type: 'exam' as const,
      sectionId: SECTION,
      opensAt: new Date(NOW.getTime() - 1),
      closesAt: new Date(NOW.getTime() + 1),
    };
    expect(decide('enrolled_in_window', 'exam:take', institutionResource, { isEnrolled: true })).toMatchObject({
      allowed: false,
      reason: 'invalid_resource',
    });
    expect(
      decide(
        'enrolled_in_window',
        'exam:take',
        { ...openExam, studentUserId: OTHER } as PolicyResource,
        { isEnrolled: true },
      ),
    ).toMatchObject({ allowed: false, reason: 'not_enrolled' });
    expect(
      decide('enrolled_in_window', 'exam:take', openExam, { isEnrolled: false }),
    ).toMatchObject({ allowed: false, reason: 'not_enrolled' });
    expect(
      decide(
        'enrolled_in_window',
        'exam:take',
        { type: 'exam', sectionId: SECTION, opensAt: null, closesAt: openExam.closesAt },
        { isEnrolled: true },
      ),
    ).toMatchObject({ allowed: false, reason: 'invalid_resource' });
    expect(
      decide(
        'enrolled_in_window',
        'exam:take',
        { type: 'exam', sectionId: SECTION, opensAt: openExam.opensAt, closesAt: null },
        { isEnrolled: true },
      ),
    ).toMatchObject({ allowed: false, reason: 'invalid_resource' });
    expect(
      decide(
        'enrolled_in_window',
        'exam:take',
        { type: 'exam', sectionId: SECTION, opensAt: 'not-a-date', closesAt: openExam.closesAt },
        { isEnrolled: true },
      ),
    ).toMatchObject({ allowed: false, reason: 'invalid_resource' });
    expect(
      decide(
        'enrolled_in_window',
        'exam:take',
        { type: 'exam', sectionId: SECTION, opensAt: openExam.opensAt, closesAt: 'not-a-date' },
        { isEnrolled: true },
      ),
    ).toMatchObject({ allowed: false, reason: 'invalid_resource' });
  });

  it('enrolled_in_window parses ISO date strings for the window', () => {
    const resource = {
      type: 'exam' as const,
      sectionId: SECTION,
      opensAt: new Date(NOW.getTime() - 1).toISOString(),
      closesAt: new Date(NOW.getTime() + 1).toISOString(),
    };
    expect(decide('enrolled_in_window', 'exam:take', resource, { isEnrolled: true })).toMatchObject({
      allowed: true,
    });
  });

  it('enrolled_not_in_exam rejects missing section, other targets and non-enrollment, then checks active exam', () => {
    expect(decide('enrolled_not_in_exam', 'ai:tutor', institutionResource, { isEnrolled: true })).toMatchObject({
      allowed: false,
      reason: 'invalid_resource',
    });
    expect(
      decide(
        'enrolled_not_in_exam',
        'ai:tutor',
        { type: 'student', studentUserId: OTHER, sectionId: SECTION },
        { isEnrolled: true },
      ),
    ).toMatchObject({ allowed: false, reason: 'not_enrolled' });
    expect(
      decide(
        'enrolled_not_in_exam',
        'ai:tutor',
        { type: 'tutor', sectionId: SECTION },
        { isEnrolled: false, hasActiveExam: true },
      ),
    ).toMatchObject({ allowed: false, reason: 'not_enrolled' });
    expect(
      decide(
        'enrolled_not_in_exam',
        'ai:tutor',
        { type: 'tutor', sectionId: SECTION },
        { isEnrolled: true, hasActiveExam: true },
      ),
    ).toMatchObject({ allowed: false, reason: 'tutor_locked_exam' });
    expect(
      decide(
        'enrolled_not_in_exam',
        'ai:tutor',
        { type: 'tutor', sectionId: SECTION },
        { isEnrolled: true, hasActiveExam: false },
      ),
    ).toMatchObject({ allowed: true });
  });
});

describe('evaluatePolicy - own / own_published targets and publication edges', () => {
  const past = new Date(NOW.getTime() - 1);
  const future = new Date(NOW.getTime() + 1);
  const ownResource = (extra: Record<string, unknown> = {}): PolicyResource =>
    ({ type: 'section', sectionId: SECTION, ...extra }) as unknown as PolicyResource;
  const grade = (studentUserId: string, publishedAt?: Date | string | null): PolicyResource => ({
    type: 'grade',
    sectionId: SECTION,
    studentUserId,
    publishedAt,
  });

  it('own resolves studentUserId, then ownerUserId, and rejects resources with neither', () => {
    expect(decide('own', 'attendance:view', institutionResource)).toMatchObject({
      allowed: false,
      reason: 'invalid_resource',
    });
    expect(decide('own', 'content:view', ownResource({ ownerUserId: SELF }))).toMatchObject({
      allowed: true,
    });
    expect(decide('own', 'content:view', ownResource({ ownerUserId: OTHER }))).toMatchObject({
      allowed: false,
      reason: 'self_only',
    });
    expect(decide('own', 'attendance:view', { type: 'attendance', studentUserId: SELF })).toMatchObject({
      allowed: true,
    });
  });

  it('own on a non-grade resource does not require a publication date; grade context does', () => {
    expect(decide('own', 'attendance:view', { type: 'attendance', studentUserId: SELF })).toMatchObject({
      allowed: true,
    });
    expect(decide('own', 'grade:view', grade(SELF, null))).toMatchObject({
      allowed: false,
      reason: 'not_published',
    });
    expect(decide('own', 'attendance:view', grade(SELF, null))).toMatchObject({
      allowed: false,
      reason: 'not_published',
    });
    expect(decide('own', 'attendance:view', grade(SELF, past))).toMatchObject({ allowed: true });
    expect(decide('own', 'grade:view', grade(SELF, future))).toMatchObject({
      allowed: false,
      reason: 'not_published',
    });
    expect(decide('own', 'grade:view', grade(SELF, NOW))).toMatchObject({ allowed: true });
    expect(decide('own', 'grade:view', grade(SELF, past.toISOString()))).toMatchObject({ allowed: true });
    expect(decide('own', 'grade:view', grade(SELF, 'not-a-date'))).toMatchObject({
      allowed: false,
      reason: 'not_published',
    });
  });

  it('own_published always requires a valid publication date, even for non-grade actions', () => {
    expect(decide('own_published', 'attendance:view', institutionResource)).toMatchObject({
      allowed: false,
      reason: 'invalid_resource',
    });
    expect(
      decide(
        'own_published',
        'attendance:view',
        ownResource({ ownerUserId: SELF, publishedAt: past }),
      ),
    ).toMatchObject({ allowed: true });
    expect(
      decide('own_published', 'attendance:view', ownResource({ ownerUserId: SELF })),
    ).toMatchObject({ allowed: false, reason: 'not_published' });
    expect(decide('own_published', 'grade:view', grade(OTHER, past))).toMatchObject({
      allowed: false,
      reason: 'self_only',
    });
    expect(decide('own_published', 'grade:view', grade(SELF, null))).toMatchObject({
      allowed: false,
      reason: 'not_published',
    });
    expect(decide('own_published', 'grade:view', grade(SELF, future))).toMatchObject({
      allowed: false,
      reason: 'not_published',
    });
    expect(decide('own_published', 'grade:view', grade(SELF, NOW))).toMatchObject({ allowed: true });
    expect(decide('own_published', 'grade:view', grade(SELF, past.toISOString()))).toMatchObject({
      allowed: true,
    });
    expect(decide('own_published', 'grade:view', grade(SELF, 'not-a-date'))).toMatchObject({
      allowed: false,
      reason: 'not_published',
    });
  });
});

describe('evaluatePolicy - guardian child / child_published edges', () => {
  const past = new Date(NOW.getTime() - 1);
  const future = new Date(NOW.getTime() + 1);
  const grade = (publishedAt?: Date | string | null): PolicyResource => ({
    type: 'grade',
    sectionId: SECTION,
    studentUserId: OTHER,
    publishedAt,
  });

  it('child rejects missing student target and revoked/missing guardian links', () => {
    expect(decide('child', 'attendance:view', institutionResource, { isGuardian: true })).toMatchObject({
      allowed: false,
      reason: 'invalid_resource',
    });
    expect(
      decide('child', 'attendance:view', { type: 'attendance', studentUserId: OTHER }, { isGuardian: false }),
    ).toMatchObject({ allowed: false, reason: 'guardian_link_missing' });
    expect(
      decide('child', 'attendance:view', { type: 'attendance', studentUserId: OTHER }, { isGuardian: true }),
    ).toMatchObject({ allowed: true });
  });

  it('child publication checks cover null, future, exact-now, past, string and invalid dates', () => {
    expect(decide('child', 'grade:view', grade(null), { isGuardian: true })).toMatchObject({
      allowed: false,
      reason: 'not_published',
    });
    expect(decide('child', 'grade:view', grade(future), { isGuardian: true })).toMatchObject({
      allowed: false,
      reason: 'not_published',
    });
    expect(decide('child', 'grade:view', grade(NOW), { isGuardian: true })).toMatchObject({ allowed: true });
    expect(decide('child', 'grade:view', grade(past), { isGuardian: true })).toMatchObject({ allowed: true });
    expect(decide('child', 'grade:view', grade(past.toISOString()), { isGuardian: true })).toMatchObject({
      allowed: true,
    });
    expect(decide('child', 'grade:view', grade('not-a-date'), { isGuardian: true })).toMatchObject({
      allowed: false,
      reason: 'not_published',
    });
  });

  it('child_published checks target, then guardian link, then publication (always required)', () => {
    expect(decide('child_published', 'grade:view', institutionResource, { isGuardian: true })).toMatchObject({
      allowed: false,
      reason: 'invalid_resource',
    });
    expect(decide('child_published', 'grade:view', grade(null), { isGuardian: false })).toMatchObject({
      allowed: false,
      reason: 'guardian_link_missing',
    });
    expect(
      decide('child_published', 'attendance:view', { type: 'attendance', studentUserId: OTHER }, { isGuardian: true }),
    ).toMatchObject({ allowed: false, reason: 'not_published' });
    expect(decide('child_published', 'grade:view', grade(null), { isGuardian: true })).toMatchObject({
      allowed: false,
      reason: 'not_published',
    });
    expect(decide('child_published', 'grade:view', grade(future), { isGuardian: true })).toMatchObject({
      allowed: false,
      reason: 'not_published',
    });
    expect(decide('child_published', 'grade:view', grade(NOW), { isGuardian: true })).toMatchObject({
      allowed: true,
    });
    expect(decide('child_published', 'grade:view', grade(past), { isGuardian: true })).toMatchObject({
      allowed: true,
    });
    expect(decide('child_published', 'grade:view', grade('not-a-date'), { isGuardian: true })).toMatchObject({
      allowed: false,
      reason: 'not_published',
    });
  });
});

describe('evaluatePolicy - attendance self_qr and teacher student scope edges', () => {
  it('self_qr falls back to subject user id, requires sectionId, and denies other targets', () => {
    expect(
      decide('self_qr', 'attendance:mark', { type: 'attendance', studentUserId: SELF }, { isEnrolled: true }),
    ).toMatchObject({ allowed: false, reason: 'invalid_resource' });
    expect(decide('self_qr', 'attendance:mark', sectionResource, { isEnrolled: true })).toMatchObject({
      allowed: true,
    });
    expect(decide('self_qr', 'attendance:mark', sectionResource, { isEnrolled: false })).toMatchObject({
      allowed: false,
      reason: 'not_enrolled',
    });
    expect(
      decide(
        'self_qr',
        'attendance:mark',
        { type: 'attendance', sectionId: SECTION, studentUserId: OTHER },
        { isEnrolled: true },
      ),
    ).toMatchObject({ allowed: false, reason: 'self_only' });
  });

  it('students_own_sections checks the target student and teacher-section fact, with optional sectionId', () => {
    expect(decide('students_own_sections', 'user:invite', institutionResource, { isStudentInTeachersSection: true })).toMatchObject({
      allowed: false,
      reason: 'invalid_resource',
    });
    expect(
      decide(
        'students_own_sections',
        'user:invite',
        { type: 'student', studentUserId: OTHER, sectionId: SECTION },
        { isStudentInTeachersSection: true },
      ),
    ).toMatchObject({ allowed: true });
    expect(
      decide(
        'students_own_sections',
        'user:invite',
        { type: 'student', studentUserId: OTHER, sectionId: SECTION },
        { isStudentInTeachersSection: false },
      ),
    ).toMatchObject({ allowed: false, reason: 'section_not_assigned' });
  });
});

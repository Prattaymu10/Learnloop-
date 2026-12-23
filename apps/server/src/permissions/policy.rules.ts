import type { PolicyAction, PolicyDecision, PolicyFacts, PolicyResource, PolicySubject } from './policy.types.js';

/**
 * Pure ABAC evaluator (FR-1.8). `PolicyService` loads the relationship facts
 * from Postgres and delegates here, which keeps every rule exhaustively
 * table-testable without a database.
 */

function toDate(value: Date | string | null | undefined): Date | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function studentTarget(resource: PolicyResource): string | undefined {
  if ('studentUserId' in resource) return resource.studentUserId;
  return undefined;
}

function resolveOwnTarget(resource: PolicyResource): string | undefined {
  if ('studentUserId' in resource) return resource.studentUserId;
  if ('ownerUserId' in resource) {
    return (resource as { ownerUserId?: string }).ownerUserId;
  }
  return undefined;
}

function isGradeContext(action: PolicyAction, resource: PolicyResource): boolean {
  return resource.type === 'grade' || action === 'grade:view';
}

function publicationDecision(
  action: PolicyAction,
  resource: PolicyResource,
  now: Date,
  alwaysRequirePublished: boolean,
): PolicyDecision | null {
  const requirePublished =
    alwaysRequirePublished || isGradeContext(action, resource);
  if (!requirePublished) return null;
  const publishedAt = toDate(
    'publishedAt' in resource ? resource.publishedAt : undefined,
  );
  if (!publishedAt || publishedAt.getTime() > now.getTime()) {
    return { allowed: false, reason: 'not_published' };
  }
  return null;
}

export function evaluatePolicy(
  scope: string | undefined,
  subject: PolicySubject,
  action: PolicyAction,
  resource: PolicyResource,
  now: Date,
  facts: PolicyFacts,
): PolicyDecision {
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw new Error('evaluatePolicy requires a valid Date for `now`');
  }
  if (!scope) return { allowed: false, reason: 'permission_missing' };
  if (!facts.branchAllowed) return { allowed: false, reason: 'branch_scope', scope };

  const deny = (reason: PolicyDecision['reason']): PolicyDecision => ({
    allowed: false,
    reason,
    scope,
  });
  const allow = (): PolicyDecision => ({ allowed: true, reason: 'allowed', scope });
  const sectionId = 'sectionId' in resource ? resource.sectionId : undefined;

  switch (scope) {
    case 'all':
      return allow();

    case 'own_sections':
      if (!sectionId) return deny('invalid_resource');
      return facts.isSectionTeacher ? allow() : deny('section_not_assigned');

    case 'assigned':
      if (!sectionId) return deny('invalid_resource');
      return facts.isSectionTa ? allow() : deny('section_not_assigned');

    case 'enrolled': {
      if (!sectionId) return deny('invalid_resource');
      const target = studentTarget(resource) ?? subject.userId;
      if (target !== subject.userId) return deny('not_enrolled');
      return facts.isEnrolled ? allow() : deny('not_enrolled');
    }

    case 'enrolled_in_window': {
      if (!sectionId) return deny('invalid_resource');
      const target = studentTarget(resource) ?? subject.userId;
      if (target !== subject.userId || !facts.isEnrolled) return deny('not_enrolled');
      const opensAt = toDate('opensAt' in resource ? resource.opensAt : undefined);
      const closesAt = toDate('closesAt' in resource ? resource.closesAt : undefined);
      if (!opensAt || !closesAt) return deny('invalid_resource');
      // Window is [opensAt, closesAt): open at start, closed at the deadline second.
      if (now.getTime() < opensAt.getTime() || now.getTime() >= closesAt.getTime()) {
        return deny('exam_window_closed');
      }
      return allow();
    }

    case 'enrolled_not_in_exam': {
      if (!sectionId) return deny('invalid_resource');
      const target = studentTarget(resource) ?? subject.userId;
      if (target !== subject.userId || !facts.isEnrolled) return deny('not_enrolled');
      if (facts.hasActiveExam) return deny('tutor_locked_exam');
      return allow();
    }

    case 'own': {
      const target = resolveOwnTarget(resource);
      if (!target) return deny('invalid_resource');
      if (target !== subject.userId) return deny('self_only');
      const publication = publicationDecision(action, resource, now, false);
      return publication ?? allow();
    }

    case 'own_published': {
      const target = resolveOwnTarget(resource);
      if (!target) return deny('invalid_resource');
      if (target !== subject.userId) return deny('self_only');
      const publication = publicationDecision(action, resource, now, true);
      return publication ?? allow();
    }

    case 'child': {
      const target = studentTarget(resource);
      if (!target) return deny('invalid_resource');
      if (!facts.isGuardian) return deny('guardian_link_missing');
      const publication = publicationDecision(action, resource, now, false);
      return publication ?? allow();
    }

    case 'child_published': {
      const target = studentTarget(resource);
      if (!target) return deny('invalid_resource');
      if (!facts.isGuardian) return deny('guardian_link_missing');
      const publication = publicationDecision(action, resource, now, true);
      return publication ?? allow();
    }

    case 'self_qr': {
      if (!sectionId) return deny('invalid_resource');
      const target = studentTarget(resource) ?? subject.userId;
      if (target !== subject.userId) return deny('self_only');
      return facts.isEnrolled ? allow() : deny('not_enrolled');
    }

    case 'students_own_sections': {
      const target = studentTarget(resource);
      if (!target) return deny('invalid_resource');
      return facts.isStudentInTeachersSection
        ? allow()
        : deny('section_not_assigned');
    }

    default:
      return deny('unknown_scope');
  }
}

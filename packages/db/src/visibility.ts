import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import type { AccessSubject } from '@learnloop/shared';
import { enrollments, sectionStaff, sections } from './schema/academic.js';
import { grades } from './schema/assessment.js';
import { guardianLinks } from './schema/tenancy.js';

/**
 * Reusable Drizzle WHERE fragments for ABAC list queries (FR-1.9).
 *
 * Every list query must filter inside SQL rather than fetching a tenant's rows
 * and trimming them in JavaScript. These fragments are built from the same
 * `AccessSubject.scopes` / `branchScope` vocabulary as `PolicyService`.
 * Row-Level Security still enforces tenant isolation underneath; these
 * fragments add the role/relationship/time visibility rules on top.
 */

function branchScopeOnSections(subject: AccessSubject): SQL {
  if (subject.branchScope === null) return sql`true`;
  if (subject.branchScope.length === 0) return sql`false`;
  return inArray(sections.branchId, subject.branchScope) as SQL;
}

/**
 * Branch-scope condition for a grade row: resolve the grade's section branch
 * and require it to be in the subject's branch allow-list. Institution-wide
 * memberships (`branchScope === null`) are unrestricted.
 */
function branchScopeOnGrades(subject: AccessSubject): SQL {
  if (subject.branchScope === null) return sql`true`;
  if (subject.branchScope.length === 0) return sql`false`;
  return sql`exists (
    select 1 from ${sections}
    where ${sections.id} = ${grades.sectionId}
      and ${inArray(sections.branchId, subject.branchScope)}
  )`;
}

/**
 * `visibleSectionsWhere(user)` filters the `sections` table for the caller's
 * `content:view` scope:
 *  - all            -> every section (within branch scope)
 *  - own_sections   -> sections where the user is `section_staff.role = 'teacher'`
 *  - assigned       -> sections where the user is `section_staff.role = 'ta'`
 *  - enrolled       -> sections where the user has an active enrollment
 *  - child          -> sections of actively linked children (when granted)
 *  - anything else  -> no rows (fail closed)
 */
export function visibleSectionsWhere(user: AccessSubject): SQL {
  const scope = user.scopes['content:view'];
  let scopeCondition: SQL;

  switch (scope) {
    case 'all':
      scopeCondition = sql`true`;
      break;
    case 'own_sections':
      scopeCondition = sql`exists (
        select 1 from ${sectionStaff}
        where ${sectionStaff.sectionId} = ${sections.id}
          and ${sectionStaff.userId} = ${user.userId}
          and ${sectionStaff.role} = 'teacher'
      )`;
      break;
    case 'assigned':
      scopeCondition = sql`exists (
        select 1 from ${sectionStaff}
        where ${sectionStaff.sectionId} = ${sections.id}
          and ${sectionStaff.userId} = ${user.userId}
          and ${sectionStaff.role} = 'ta'
      )`;
      break;
    case 'enrolled':
      scopeCondition = sql`exists (
        select 1 from ${enrollments}
        where ${enrollments.sectionId} = ${sections.id}
          and ${enrollments.studentUserId} = ${user.userId}
          and ${enrollments.status} = 'active'
      )`;
      break;
    case 'child':
      scopeCondition = sql`exists (
        select 1
        from ${enrollments}
        join ${guardianLinks}
          on ${guardianLinks.studentUserId} = ${enrollments.studentUserId}
         and ${guardianLinks.institutionId} = ${enrollments.institutionId}
        where ${enrollments.sectionId} = ${sections.id}
          and ${enrollments.status} = 'active'
          and ${guardianLinks.guardianUserId} = ${user.userId}
          and ${guardianLinks.status} = 'active'
      )`;
      break;
    default:
      scopeCondition = sql`false`;
  }

  return (and(scopeCondition, branchScopeOnSections(user)) ?? sql`false`) as SQL;
}

function isPublishedBy(gradesTable: typeof grades, at: Date): SQL {
  return sql`${gradesTable.publishedAt} is not null and ${gradesTable.publishedAt} <= ${at}`;
}

/**
 * `visibleGradesWhere(user, now)` filters the `grades` table for the caller's
 * `grade:view` scope and the publication time rule:
 *  - all / own_sections / assigned -> staff can see drafts in their sections
 *  - own_published / own            -> student's own grades, only when published at <= now
 *  - child_published / child        -> linked children's grades, only when published at <= now
 *  - anything else                  -> no rows (fail closed)
 *
 * Branch scope is applied to every scope by resolving the grade's section.
 */
export function visibleGradesWhere(user: AccessSubject, now: Date = new Date()): SQL {
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw new Error('visibleGradesWhere requires a valid Date for `now`');
  }
  const scope = user.scopes['grade:view'];
  let scopeCondition: SQL;

  switch (scope) {
    case 'all':
      scopeCondition = sql`true`;
      break;
    case 'own_sections':
      scopeCondition = sql`exists (
        select 1 from ${sectionStaff}
        where ${sectionStaff.sectionId} = ${grades.sectionId}
          and ${sectionStaff.userId} = ${user.userId}
          and ${sectionStaff.role} = 'teacher'
      )`;
      break;
    case 'assigned':
      scopeCondition = sql`exists (
        select 1 from ${sectionStaff}
        where ${sectionStaff.sectionId} = ${grades.sectionId}
          and ${sectionStaff.userId} = ${user.userId}
          and ${sectionStaff.role} = 'ta'
      )`;
      break;
    case 'own_published':
    case 'own':
      scopeCondition = isPublishedBy(grades, now);
      return (and(
        scopeCondition,
        eq(grades.studentUserId, user.userId),
        branchScopeOnGrades(user),
      ) ?? sql`false`) as SQL;
    case 'child_published':
    case 'child':
      scopeCondition = sql`exists (
        select 1 from ${guardianLinks}
        where ${guardianLinks.studentUserId} = ${grades.studentUserId}
          and ${guardianLinks.guardianUserId} = ${user.userId}
          and ${guardianLinks.institutionId} = ${grades.institutionId}
          and ${guardianLinks.status} = 'active'
      )`;
      return (and(
        scopeCondition,
        isPublishedBy(grades, now),
        branchScopeOnGrades(user),
      ) ?? sql`false`) as SQL;
    default:
      scopeCondition = sql`false`;
  }

  return (and(scopeCondition, branchScopeOnGrades(user)) ?? sql`false`) as SQL;
}

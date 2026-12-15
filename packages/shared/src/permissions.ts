/**
 * Permission catalogue — mirrors the permission matrix in LearnLoop §2.3.
 *
 * Roles are data (seeded + customisable per institution); these keys are the
 * stable vocabulary that decorators (`@RequirePermission('submission:grade')`)
 * and the ABAC PolicyService speak.
 */
export const PERMISSIONS = [
  'course:manage',
  'content:upload',
  'content:view',
  'submission:create',
  'submission:grade',
  'grade:publish',
  'grade:view',
  'exam:manage',
  'exam:take',
  'attendance:mark',
  'attendance:view',
  'fee:manage',
  'fee:view',
  'ai:tutor',
  'user:invite',
  'audit:read',
] as const;

export type Permission = (typeof PERMISSIONS)[number];

export const PERMISSION_DESCRIPTIONS: Record<Permission, string> = {
  'course:manage': 'Create and manage courses, sections and the academic calendar',
  'content:upload': 'Upload and publish lessons and materials',
  'content:view': 'View lessons and materials',
  'submission:create': 'Create and submit assignment versions',
  'submission:grade': 'Grade submissions',
  'grade:publish': 'Publish grades to students and guardians',
  'grade:view': 'View grades',
  'exam:manage': 'Create, schedule and manage exams',
  'exam:take': 'Attempt an exam inside its window',
  'attendance:mark': 'Mark or self-check attendance',
  'attendance:view': 'View attendance records',
  'fee:manage': 'Manage fee plans, invoices, payments and waivers',
  'fee:view': 'View invoices and payments',
  'ai:tutor': 'Use the course AI tutor',
  'user:invite': 'Invite or onboard users',
  'audit:read': 'Read the audit log',
};

/**
 * Scope qualifiers attached to a role→permission grant. They map 1:1 to the
 * ABAC conditions evaluated by `PolicyService.can(user, action, resource, now)`.
 */
export const ACCESS_SCOPES = [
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
] as const;

export type AccessScope = (typeof ACCESS_SCOPES)[number];

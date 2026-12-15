import type { AccessScope, Permission } from './permissions.js';

/**
 * Seeded system roles (LearnLoop §2.2). `super_admin` is the platform operator:
 * it has no standing tenant permissions and acts only through audited
 * impersonation, so its matrix entry is intentionally empty.
 */
export const SYSTEM_ROLES = [
  'super_admin',
  'owner',
  'admin',
  'teacher',
  'ta',
  'student',
  'parent',
  'accountant',
] as const;

export type SystemRole = (typeof SYSTEM_ROLES)[number];

export interface RoleDefinition {
  key: SystemRole;
  name: string;
  description: string;
  /** false only for platform-level roles that do not belong to an institution */
  institutionScoped: boolean;
}

export const ROLE_DEFINITIONS: Record<SystemRole, RoleDefinition> = {
  super_admin: {
    key: 'super_admin',
    name: 'Platform Super Admin',
    description: 'SaaS operator with cross-tenant support access and audited impersonation',
    institutionScoped: false,
  },
  owner: {
    key: 'owner',
    name: 'Institution Owner',
    description: 'Owns the institution, manages billing and plan, can delete the institution',
    institutionScoped: true,
  },
  admin: {
    key: 'admin',
    name: 'Admin / Principal',
    description: 'Manages users, courses, sections, calendar and settings (institution or branch scoped)',
    institutionScoped: true,
  },
  teacher: {
    key: 'teacher',
    name: 'Teacher',
    description: 'Manages content, assignments, exams, grading and attendance for their own sections',
    institutionScoped: true,
  },
  ta: {
    key: 'ta',
    name: 'Teaching Assistant',
    description: 'Grades and marks attendance only for assigned sections and assignments',
    institutionScoped: true,
  },
  student: {
    key: 'student',
    name: 'Student',
    description: 'Views enrolled content, submits work, takes exams and uses the AI tutor',
    institutionScoped: true,
  },
  parent: {
    key: 'parent',
    name: 'Parent / Guardian',
    description: "Sees only linked children's attendance, published grades, fees and announcements",
    institutionScoped: true,
  },
  accountant: {
    key: 'accountant',
    name: 'Accountant',
    description: 'Manages fees and payments; sees no grades or content',
    institutionScoped: true,
  },
};

export type RolePermissionMatrix = Record<SystemRole, Partial<Record<Permission, AccessScope>>>;

/** Default grants mirroring the permission matrix in LearnLoop §2.3. */
export const DEFAULT_ROLE_PERMISSIONS: RolePermissionMatrix = {
  super_admin: {},
  owner: {
    'course:manage': 'all',
    'content:upload': 'all',
    'content:view': 'all',
    'grade:publish': 'all',
    'grade:view': 'all',
    'exam:manage': 'all',
    'attendance:view': 'all',
    'fee:manage': 'all',
    'fee:view': 'all',
    'user:invite': 'all',
    'audit:read': 'all',
  },
  admin: {
    'course:manage': 'all',
    'content:upload': 'all',
    'content:view': 'all',
    'submission:grade': 'all',
    'grade:publish': 'all',
    'grade:view': 'all',
    'exam:manage': 'all',
    'attendance:mark': 'all',
    'attendance:view': 'all',
    'fee:manage': 'all',
    'fee:view': 'all',
    'user:invite': 'all',
    'audit:read': 'all',
  },
  teacher: {
    'course:manage': 'own_sections',
    'content:upload': 'own_sections',
    'content:view': 'own_sections',
    'submission:grade': 'own_sections',
    'grade:publish': 'own_sections',
    'grade:view': 'own_sections',
    'exam:manage': 'own_sections',
    'attendance:mark': 'own_sections',
    'attendance:view': 'own_sections',
    'ai:tutor': 'all',
    'user:invite': 'students_own_sections',
  },
  ta: {
    'content:upload': 'assigned',
    'content:view': 'assigned',
    'submission:grade': 'assigned',
    'grade:view': 'assigned',
    'attendance:mark': 'assigned',
    'attendance:view': 'assigned',
    'ai:tutor': 'all',
  },
  student: {
    'content:view': 'enrolled',
    'submission:create': 'enrolled',
    'grade:view': 'own_published',
    'exam:take': 'enrolled_in_window',
    'attendance:mark': 'self_qr',
    'attendance:view': 'own',
    'ai:tutor': 'enrolled_not_in_exam',
  },
  parent: {
    'grade:view': 'child_published',
    'attendance:view': 'child',
    'fee:view': 'child',
  },
  accountant: {
    'fee:manage': 'all',
    'fee:view': 'all',
  },
};

/** Returns the scope granted to `role` for `permission`, or undefined if denied. */
export function scopeFor(role: SystemRole, permission: Permission): AccessScope | undefined {
  return DEFAULT_ROLE_PERMISSIONS[role][permission];
}

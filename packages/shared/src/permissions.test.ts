import { describe, expect, it } from 'vitest';
import { ACCESS_SCOPES, PERMISSIONS, type Permission } from './permissions.js';
import {
  DEFAULT_ROLE_PERMISSIONS,
  SYSTEM_ROLES,
  scopeFor,
  type RolePermissionMatrix,
  type SystemRole,
} from './roles.js';

const permissionSet = new Set<string>(PERMISSIONS);
const scopeSet = new Set<string>(ACCESS_SCOPES);

/**
 * Explicit expected role -> permission -> scope table from the LearnLoop
 * permission matrix (§2.3). Every role × permission cell (8 × 16 = 128) is
 * asserted below, so adding/removing a default grant requires updating this
 * reviewable table.
 */
const EXPECTED_MATRIX: RolePermissionMatrix = {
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

describe('permission catalogue', () => {
  it('contains no duplicate permission keys', () => {
    expect(permissionSet.size).toBe(PERMISSIONS.length);
  });

  it('defines a default matrix entry for every system role', () => {
    for (const role of SYSTEM_ROLES) {
      expect(DEFAULT_ROLE_PERMISSIONS[role]).toBeDefined();
    }
  });

  it('only grants known permissions with known scopes', () => {
    for (const role of SYSTEM_ROLES) {
      for (const [permission, scope] of Object.entries(DEFAULT_ROLE_PERMISSIONS[role])) {
        expect(permissionSet.has(permission), `${role} -> ${permission}`).toBe(true);
        expect(scopeSet.has(scope as string), `${role} -> ${permission}: ${scope}`).toBe(true);
      }
    }
  });
});

describe('seeded role matrix (spec §2.3)', () => {
  it('lets the owner manage the institution but never take exams or submit work', () => {
    expect(scopeFor('owner', 'course:manage')).toBe('all');
    expect(scopeFor('owner', 'audit:read')).toBe('all');
    expect(scopeFor('owner', 'exam:take')).toBeUndefined();
    expect(scopeFor('owner', 'submission:create')).toBeUndefined();
  });

  it('keeps the platform super admin free of standing tenant permissions', () => {
    for (const permission of PERMISSIONS) {
      expect(scopeFor('super_admin', permission)).toBeUndefined();
    }
  });

  it('limits teachers and TAs to their sections', () => {
    expect(scopeFor('teacher', 'submission:grade')).toBe('own_sections');
    expect(scopeFor('teacher', 'grade:publish')).toBe('own_sections');
    expect(scopeFor('teacher', 'fee:manage')).toBeUndefined();
    expect(scopeFor('ta', 'submission:grade')).toBe('assigned');
    expect(scopeFor('ta', 'grade:publish')).toBeUndefined();
    expect(scopeFor('ta', 'course:manage')).toBeUndefined();
  });

  it('gates student visibility on enrollment, publication and exam time', () => {
    expect(scopeFor('student', 'grade:view')).toBe('own_published');
    expect(scopeFor('student', 'exam:take')).toBe('enrolled_in_window');
    expect(scopeFor('student', 'ai:tutor')).toBe('enrolled_not_in_exam');
    expect(scopeFor('student', 'submission:grade')).toBeUndefined();
    expect(scopeFor('student', 'audit:read')).toBeUndefined();
  });

  it('scopes parents strictly to their linked children', () => {
    expect(scopeFor('parent', 'grade:view')).toBe('child_published');
    expect(scopeFor('parent', 'attendance:view')).toBe('child');
    expect(scopeFor('parent', 'fee:view')).toBe('child');
    expect(scopeFor('parent', 'content:view')).toBeUndefined();
  });

  it('gives accountants fees only', () => {
    const granted = Object.keys(DEFAULT_ROLE_PERMISSIONS.accountant) as Permission[];
    expect(granted.sort()).toEqual(['fee:manage', 'fee:view']);
  });
});

describe('exhaustive role × permission matrix (8 roles × 16 permissions)', () => {
  const combos: Array<[SystemRole, Permission]> = [];
  for (const role of SYSTEM_ROLES) {
    for (const permission of PERMISSIONS) {
      combos.push([role, permission]);
    }
  }

  it('covers every role × permission combination exactly once', () => {
    expect(SYSTEM_ROLES).toHaveLength(8);
    expect(PERMISSIONS).toHaveLength(16);
    expect(combos).toHaveLength(128);
    expect(new Set(combos.map(([role, permission]) => `${role}:${permission}`)).size).toBe(128);
  });

  it('the explicit expected table covers only known roles, permissions and scopes', () => {
    expect(Object.keys(EXPECTED_MATRIX).sort()).toEqual([...SYSTEM_ROLES].sort());
    const grants = Object.entries(EXPECTED_MATRIX).flatMap(([role, entries]) =>
      Object.entries(entries).map(([permission, scope]) => ({ role, permission, scope })),
    );
    expect(grants).toHaveLength(54);
    for (const grant of grants) {
      expect(permissionSet.has(grant.permission), `${grant.role} -> ${grant.permission}`).toBe(true);
      expect(scopeSet.has(grant.scope as string), `${grant.role} -> ${grant.permission}`).toBe(true);
    }
  });

  it.each(combos)('%s -> %s', (role, permission) => {
    expect(scopeFor(role, permission)).toBe(EXPECTED_MATRIX[role][permission]);
  });

  it('default matrix equals the reviewed explicit expected matrix', () => {
    expect(DEFAULT_ROLE_PERMISSIONS).toEqual(EXPECTED_MATRIX);
  });
});

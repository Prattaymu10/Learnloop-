import { describe, expect, it } from 'vitest';
import { ACCESS_SCOPES, PERMISSIONS, type Permission } from './permissions.js';
import { DEFAULT_ROLE_PERMISSIONS, SYSTEM_ROLES, scopeFor } from './roles.js';

const permissionSet = new Set<string>(PERMISSIONS);
const scopeSet = new Set<string>(ACCESS_SCOPES);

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

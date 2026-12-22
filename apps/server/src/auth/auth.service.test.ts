import { describe, expect, it } from 'vitest';
import { googleLoginAllowedForRoles } from './auth.service';

describe('googleLoginAllowedForRoles', () => {
  it('allows accounts with no active membership yet (new or pending users)', () => {
    expect(googleLoginAllowedForRoles([])).toBe(true);
  });

  it('allows staff and student roles', () => {
    for (const role of ['owner', 'admin', 'accountant', 'teacher', 'ta', 'student']) {
      expect(googleLoginAllowedForRoles([role])).toBe(true);
    }
  });

  it('rejects accounts that only hold parent memberships', () => {
    expect(googleLoginAllowedForRoles(['parent'])).toBe(false);
  });

  it('allows a parent who also holds a staff or student role in another institution', () => {
    expect(googleLoginAllowedForRoles(['parent', 'teacher'])).toBe(true);
  });
});

import type { AccessScope, Permission } from './permissions.js';

/**
 * Effective access subject passed to the ABAC `PolicyService` and to the
 * reusable Drizzle visibility fragments (`visibleSectionsWhere`,
 * `visibleGradesWhere`).
 *
 * `scopes` maps each granted permission key to its `AccessScope` qualifier
 * (for example `{ 'grade:view': 'child_published' }`). `branchScope` is the
 * membership's branch allow-list: `null` means institution-wide, an array
 * limits the subject to those branch ids.
 */
export interface AccessSubject {
  userId: string;
  institutionId: string;
  role: string;
  scopes: Record<string, string>;
  branchScope: string[] | null;
}

/** Returns the access scope granted for `permission`, or undefined if denied. */
export function scopeOf(
  subject: Pick<AccessSubject, 'scopes'>,
  permission: Permission,
): AccessScope | undefined {
  const scope = subject.scopes[permission];
  return typeof scope === 'string' ? (scope as AccessScope) : undefined;
}

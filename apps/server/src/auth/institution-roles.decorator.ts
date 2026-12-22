import { SetMetadata } from '@nestjs/common';

export const INSTITUTION_ROLES_KEY = 'learnloop:institution_roles';

/**
 * Temporary role allow-list for Phase 1 Step 3 endpoints. Step 4 replaces the
 * coarse check with `@RequirePermission(...)` + PolicyService ABAC evaluation.
 */
export const InstitutionRoles = (...roles: string[]) => SetMetadata(INSTITUTION_ROLES_KEY, roles);

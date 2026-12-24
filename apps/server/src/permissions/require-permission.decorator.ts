import { SetMetadata } from '@nestjs/common';
import type { Permission } from '@learnloop/shared';
import type { Request } from 'express';
import type { PolicyResource } from './policy.types';

export const REQUIRED_PERMISSION_KEY = 'learnloop:required_permission';

export interface RequirePermissionOptions {
  /**
   * Optional concrete resource resolver passed to `PolicyService.can`.
   *
   * When omitted the guard checks that the caller's cached (user, institution)
   * permissions contain the key and leaves resource-level checks to the
   * service (`PolicyService.can`) or to SQL fragments in list queries.
   * Endpoints that act on institution-wide settings should supply
   * `resource: () => ({ type: 'institution' })` so a scoped grant such as
   * `own_sections` / `students_own_sections` cannot pass.
   */
  resource?: (req: Request) => PolicyResource;
  /** Optional custom detail for the 403 problem response. */
  detail?: string;
  /**
   * Additional permission keys that also satisfy the route check (any one of
   * primary or listed keys is enough). Used by context-polymorphic routes such
   * as uploads where lesson uploads need `content:upload` and submission
   * uploads need `submission:create`; the service then enforces the exact key.
   */
  anyOf?: Permission[];
}

export interface RequiredPermissionMetadata {
  permission: Permission;
  options: RequirePermissionOptions;
}

/** Declares the permission key required to invoke a route (FR-1.7). */
export const RequirePermission = (
  permission: Permission,
  options: RequirePermissionOptions = {},
) =>
  SetMetadata(REQUIRED_PERMISSION_KEY, {
    permission,
    options,
  } satisfies RequiredPermissionMetadata);

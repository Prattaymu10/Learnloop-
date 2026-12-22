import { Global, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { AuthModule } from '../auth/auth.module';
import { PermissionsGuard } from './permissions.guard';
import { PermissionsService } from './permissions.service';
import { PolicyService } from './policy.service';

/**
 * Permissions & ABAC module (FR-1.7-1.9).
 *
 * Global so every feature module can inject `PermissionsService` and
 * `PolicyService`; `PermissionsGuard` is registered as the global APP_GUARD
 * and only activates on routes carrying `@RequirePermission(...)`.
 */
@Global()
@Module({
  imports: [AuthModule],
  providers: [
    PermissionsService,
    PolicyService,
    PermissionsGuard,
    { provide: APP_GUARD, useClass: PermissionsGuard },
  ],
  exports: [PermissionsService, PolicyService, PermissionsGuard],
})
export class PermissionsModule {}

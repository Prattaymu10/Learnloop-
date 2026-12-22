import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { InstitutionsController } from './institutions.controller';
import { InstitutionsService } from './institutions.service';

/**
 * Institutions & branches (FR-1.4). Imports AuthModule for the TOTP policy check
 * and the exported InstitutionGuard used by controllers.
 */
@Module({
  imports: [AuthModule],
  controllers: [InstitutionsController],
  providers: [InstitutionsService],
  exports: [InstitutionsService],
})
export class InstitutionsModule {}

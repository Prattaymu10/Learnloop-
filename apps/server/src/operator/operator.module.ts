import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { ImpersonationService } from './impersonation.service';
import { OperatorController } from './operator.controller';

/** Operator access: audited super-admin impersonation (FR-1.11). */
@Module({
  imports: [AuthModule],
  controllers: [OperatorController],
  providers: [ImpersonationService],
})
export class OperatorModule {}

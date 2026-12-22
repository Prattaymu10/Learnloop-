import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { GuardiansController } from './guardians.controller';
import { GuardiansService } from './guardians.service';

/** Guardian linking: per-student link codes, SMS invites, many-to-many links (FR-1.6). */
@Module({
  imports: [AuthModule],
  controllers: [GuardiansController],
  providers: [GuardiansService],
  exports: [GuardiansService],
})
export class GuardiansModule {}

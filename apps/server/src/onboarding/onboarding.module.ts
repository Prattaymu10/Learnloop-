import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { OnboardingController } from './onboarding.controller';
import { OnboardingQueueService } from './onboarding.queue';
import { OnboardingService } from './onboarding.service';

/** Bulk onboarding API (FR-1.5): upload, job status and error-report download. */
@Module({
  imports: [AuthModule],
  controllers: [OnboardingController],
  providers: [OnboardingQueueService, OnboardingService],
  exports: [OnboardingService, OnboardingQueueService],
})
export class OnboardingModule {}

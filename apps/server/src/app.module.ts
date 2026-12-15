import { Module } from '@nestjs/common';
import { AppConfigModule } from './config/config.module';
import { HealthModule } from './health/health.module';

/**
 * API entry point module (main.api.ts).
 * Feature modules (auth, iam, institutions, courses, storage, media,
 * assignments, grading, plagiarism, ai-tutor, search, quiz, live-class, exams,
 * attendance, fees, notifications, audit, scheduler) are added phase by phase.
 */
@Module({
  imports: [AppConfigModule, HealthModule],
})
export class AppModule {}

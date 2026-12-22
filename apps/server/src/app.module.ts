import { Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { AuthModule } from './auth/auth.module';
import { AppContextModule } from './common/context/context.module';
import { ProblemDetailsFilter } from './common/problem-details.filter';
import { AppConfigModule } from './config/config.module';
import { DatabaseModule } from './database/database.module';
import { GuardiansModule } from './guardians/guardians.module';
import { HealthModule } from './health/health.module';
import { InstitutionsModule } from './institutions/institutions.module';
import { OnboardingModule } from './onboarding/onboarding.module';
import { PermissionsModule } from './permissions/permissions.module';
import { RedisModule } from './redis/redis.module';

/**
 * API entry point module (main.api.ts).
 * Feature modules (auth, iam, institutions, courses, storage, media,
 * assignments, grading, plagiarism, ai-tutor, search, quiz, live-class, exams,
 * attendance, fees, notifications, audit, scheduler) are added phase by phase.
 */
@Module({
  imports: [
    AppConfigModule,
    AppContextModule,
    DatabaseModule,
    RedisModule,
    HealthModule,
    PermissionsModule,
    AuthModule,
    InstitutionsModule,
    GuardiansModule,
    OnboardingModule,
  ],
  providers: [{ provide: APP_FILTER, useClass: ProblemDetailsFilter }],
})
export class AppModule {}

import { Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { AuditModule } from './audit/audit.module';
import { AuthModule } from './auth/auth.module';
import { AppContextModule } from './common/context/context.module';
import { ProblemDetailsFilter } from './common/problem-details.filter';
import { AppConfigModule } from './config/config.module';
import { CoursesModule } from './courses/courses.module';
import { DatabaseModule } from './database/database.module';
import { GradesModule } from './grades/grades.module';
import { GuardiansModule } from './guardians/guardians.module';
import { HealthModule } from './health/health.module';
import { InstitutionsModule } from './institutions/institutions.module';
import { MediaModule } from './media/media.module';
import { OnboardingModule } from './onboarding/onboarding.module';
import { OperatorModule } from './operator/operator.module';
import { PermissionsModule } from './permissions/permissions.module';
import { PrivacyModule } from './privacy/privacy.module';
import { RedisModule } from './redis/redis.module';
import { StorageModule } from './storage/storage.module';
import { VideoModule } from './video/video.module';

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
    AuditModule,
    StorageModule,
    HealthModule,
    PermissionsModule,
    AuthModule,
    PrivacyModule,
    InstitutionsModule,
    GuardiansModule,
    GradesModule,
    OnboardingModule,
    CoursesModule,
    MediaModule,
    VideoModule,
    OperatorModule,
  ],
  providers: [{ provide: APP_FILTER, useClass: ProblemDetailsFilter }],
})
export class AppModule {}

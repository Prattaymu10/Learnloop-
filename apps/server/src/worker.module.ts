import { Module } from '@nestjs/common';
import { AuditModule } from './audit/audit.module';
import { AuthModule } from './auth/auth.module';
import { AppContextModule } from './common/context/context.module';
import { AppConfigModule } from './config/config.module';
import { DatabaseModule } from './database/database.module';
import { MediaModule } from './media/media.module';
import { OnboardingProcessorService } from './onboarding/onboarding.processor.service';
import { OnboardingWorker } from './onboarding/onboarding.worker';
import { PermissionsModule } from './permissions/permissions.module';
import { RedisModule } from './redis/redis.module';
import { StorageModule } from './storage/storage.module';
import { VideoModule } from './video/video.module';
import { VideoWorker } from './video/video.worker';

/**
 * Worker entry point module (main.worker.ts).
 *
 * Hosts the `io` queue (bulk onboarding) and the `media` queue (quarantine
 * scanning/promotion). Phase 3 adds transcribe/grading/ai/pdf/notify queues.
 * Workers never hold sockets: they publish events to Redis and the API gateway
 * forwards them to rooms (spec A3.3).
 */
@Module({
  imports: [
    AppConfigModule,
    AppContextModule,
    DatabaseModule,
    RedisModule,
    AuditModule,
    StorageModule,
    AuthModule,
    PermissionsModule,
    MediaModule,
    VideoModule,
  ],
  providers: [OnboardingProcessorService, OnboardingWorker, VideoWorker],
})
export class WorkerModule {}

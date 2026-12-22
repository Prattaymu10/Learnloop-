import { Module } from '@nestjs/common';
import { AuthModule } from './auth/auth.module';
import { AppContextModule } from './common/context/context.module';
import { AppConfigModule } from './config/config.module';
import { DatabaseModule } from './database/database.module';
import { OnboardingProcessorService } from './onboarding/onboarding.processor.service';
import { OnboardingWorker } from './onboarding/onboarding.worker';
import { RedisModule } from './redis/redis.module';

/**
 * Worker entry point module (main.worker.ts).
 *
 * Step 3 hosts the `io` queue (bulk onboarding) here. Phase 3 adds the remaining
 * BullMQ queues (media, transcribe, grading, ai, pdf, notify) and pipeline
 * processors. Workers never hold sockets: they publish events to Redis and the
 * API gateway forwards them to rooms (spec §3.3).
 */
@Module({
  imports: [AppConfigModule, AppContextModule, DatabaseModule, RedisModule, AuthModule],
  providers: [OnboardingProcessorService, OnboardingWorker],
})
export class WorkerModule {}

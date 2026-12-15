import { Module } from '@nestjs/common';
import { AppConfigModule } from './config/config.module';

/**
 * Worker entry point module (main.worker.ts).
 *
 * Phase 3 adds the BullMQ queues (media, transcribe, grading, ai, pdf, notify, io)
 * and pipeline processors here. Workers never hold sockets: they publish events
 * to Redis and the API gateway forwards them to rooms (spec §3.3).
 */
@Module({
  imports: [AppConfigModule],
})
export class WorkerModule {}

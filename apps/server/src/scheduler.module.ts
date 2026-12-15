import { Module } from '@nestjs/common';
import { AppConfigModule } from './config/config.module';

/**
 * Scheduler entry point module (main.scheduler.ts).
 *
 * Phase 4 adds delayed jobs (assignment locks, exam open/close, auto-submit)
 * and Phase 8 adds recurring jobs (absent alerts, weekly reports, fee reminders,
 * housekeeping). Execution guarantees are documented in an ADR (FR-8.1).
 */
@Module({
  imports: [AppConfigModule],
})
export class SchedulerModule {}

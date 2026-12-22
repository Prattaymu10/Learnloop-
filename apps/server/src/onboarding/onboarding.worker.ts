import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Worker } from 'bullmq';
import type { Env } from '../config/env';
import {
  ONBOARDING_JOB_NAME,
  ONBOARDING_QUEUE,
  type OnboardingJobData,
  type OnboardingResult,
} from './onboarding.constants';
import { OnboardingProcessorService } from './onboarding.processor.service';
import { parseRedisConnectionOptions } from './onboarding.queue';

/**
 * BullMQ worker hosting the `io` queue in the worker entry point (main.worker).
 * Step 3 registers only bulk onboarding; Phase 3 adds media/transcribe/grading/
 * ai/pdf/notify queues and Flow pipelines alongside it.
 */
@Injectable()
export class OnboardingWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OnboardingWorker.name);
  private worker?: Worker<OnboardingJobData, OnboardingResult>;

  constructor(
    private readonly config: ConfigService<Env, true>,
    private readonly processor: OnboardingProcessorService,
  ) {}

  onModuleInit(): void {
    const connection = parseRedisConnectionOptions(this.config.get('REDIS_URL', { infer: true }));
    this.worker = new Worker<OnboardingJobData, OnboardingResult>(
      ONBOARDING_QUEUE,
      async (job) => {
        if (job.name !== ONBOARDING_JOB_NAME) {
          throw new Error(`Unknown job "${job.name}" on queue ${ONBOARDING_QUEUE}`);
        }
        return this.processor.process(job.data, async (progress) => {
          await job.updateProgress(progress);
        });
      },
      {
        connection,
        concurrency: 2,
        lockDuration: 120_000,
      },
    );
    this.worker.on('completed', (job) => {
      this.logger.log(`Onboarding job ${job.id} completed`);
    });
    this.worker.on('failed', (job, error) => {
      this.logger.warn(`Onboarding job ${job?.id ?? 'unknown'} failed: ${error.message}`);
    });
    this.worker.on('error', (error) => {
      this.logger.debug(`Onboarding worker error: ${error.message}`);
    });
    this.logger.log(`Worker listening on queue "${ONBOARDING_QUEUE}"`);
  }

  async onModuleDestroy(): Promise<void> {
    await this.worker?.close();
  }
}

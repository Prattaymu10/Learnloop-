import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Queue, type Job } from 'bullmq';
import type { Env } from '../config/env';
import { parseRedisConnectionOptions } from '../onboarding/onboarding.queue';
import { MEDIA_QUEUE, MEDIA_SCAN_JOB_NAME, type MediaScanJobData } from './media.constants';

/** Typed BullMQ handle for the `media` queue (quarantine scanning). */
@Injectable()
export class MediaQueueService implements OnModuleDestroy {
  private readonly logger = new Logger(MediaQueueService.name);
  private readonly queue: Queue<MediaScanJobData, void>;

  constructor(config: ConfigService<Env, true>) {
    const connection = parseRedisConnectionOptions(config.get('REDIS_URL', { infer: true }));
    this.queue = new Queue<MediaScanJobData, void>(MEDIA_QUEUE, {
      connection,
      defaultJobOptions: {
        attempts: 3,
        backoff: { type: 'exponential', delay: 5_000 },
        removeOnComplete: { age: 86_400, count: 1_000 },
        removeOnFail: { age: 7 * 86_400, count: 1_000 },
      },
    });
    this.queue.on('error', (error: Error) => {
      this.logger.debug(`Media queue error: ${error.message}`);
    });
  }

  async enqueueScan(data: MediaScanJobData): Promise<void> {
    await this.queue.add(MEDIA_SCAN_JOB_NAME, data, { jobId: `${data.uploadId}` });
  }

  async getJob(uploadId: string): Promise<Job<MediaScanJobData, void> | undefined> {
    return this.queue.getJob(uploadId);
  }

  async onModuleDestroy(): Promise<void> {
    await this.queue.close();
  }
}

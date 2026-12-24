import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Worker } from 'bullmq';
import type { Env } from '../config/env';
import { parseRedisConnectionOptions } from '../onboarding/onboarding.queue';
import { MEDIA_QUEUE, MEDIA_SCAN_JOB_NAME, type MediaScanJobData } from './media.constants';
import { MediaScanService } from './media-scan.service';

/** BullMQ worker for the `media` queue (quarantine scan → clean/infected). */
@Injectable()
export class MediaWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MediaWorker.name);
  private worker?: Worker<MediaScanJobData, void>;

  constructor(
    private readonly config: ConfigService<Env, true>,
    private readonly scanner: MediaScanService,
  ) {}

  onModuleInit(): void {
    const connection = parseRedisConnectionOptions(this.config.get('REDIS_URL', { infer: true }));
    this.worker = new Worker<MediaScanJobData, void>(
      MEDIA_QUEUE,
      async (job) => {
        if (job.name !== MEDIA_SCAN_JOB_NAME) {
          throw new Error(`Unknown job "${job.name}" on queue ${MEDIA_QUEUE}`);
        }
        const result = await this.scanner.scanUpload(job.data.institutionId, job.data.uploadId);
        if (result.status === 'quarantined') {
          throw new Error(result.scanNote ?? 'Scanner unavailable; upload remains quarantined');
        }
      },
      { connection, concurrency: 2, lockDuration: 120_000 },
    );
    this.worker.on('completed', (job) => {
      this.logger.log(`Media scan job ${job.id} completed`);
    });
    this.worker.on('failed', (job, error) => {
      this.logger.warn(`Media scan job ${job?.id ?? 'unknown'} failed: ${error.message}`);
    });
    this.worker.on('error', (error) => {
      this.logger.debug(`Media worker error: ${error.message}`);
    });
    this.logger.log(`Worker listening on queue "${MEDIA_QUEUE}"`);
  }

  async onModuleDestroy(): Promise<void> {
    await this.worker?.close();
  }
}

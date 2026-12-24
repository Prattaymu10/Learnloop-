import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { UnrecoverableError, Worker, type Job } from 'bullmq';
import type { Env } from '../config/env';
import { MEDIA_QUEUE, MEDIA_SCAN_JOB_NAME, type MediaScanJobData } from '../media/media.constants';
import { MediaScanService } from '../media/media-scan.service';
import { parseRedisConnectionOptions } from '../onboarding/onboarding.queue';
import {
  MEDIA_QUEUE_NAME,
  TRANSCRIBE_QUEUE_NAME,
  VIDEO_JOB_NAMES,
  type ChunkJobData,
  type ExtractAudioJobData,
  type FinalizeLessonJobData,
  type PosterJobData,
  type ProbeJobData,
  type RenditionJobData,
  type SpriteJobData,
  type TranscribeJobData,
  type VideoJobBase,
} from './video.constants';
import { errorMessageOf, isPermanentVideoError } from './video.errors';
import { VideoPipelineService } from './video.pipeline.service';

/**
 * BullMQ worker hosting the `media` queue (quarantine scan + video pipeline
 * jobs) and the `transcribe` queue (Whisper ASR). Phase 3 consolidates every
 * consumer of `media` here because BullMQ delivers all jobs on a queue to any
 * worker listening on it.
 *
 * Concurrency: `MEDIA_WORKER_CONCURRENCY` (1-2) bounds CPU-bound transcode
 * jobs per worker; per-tenant Redis leases provide fairness across tenants.
 * Workers never hold sockets: progress is published to Redis by the pipeline.
 */
@Injectable()
export class VideoWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(VideoWorker.name);
  private mediaWorker?: Worker;
  private transcribeWorker?: Worker;

  constructor(
    private readonly config: ConfigService<Env, true>,
    private readonly scanner: MediaScanService,
    private readonly pipeline: VideoPipelineService,
  ) {}

  onModuleInit(): void {
    const connection = parseRedisConnectionOptions(this.config.get('REDIS_URL', { infer: true }));
    const mediaConcurrency = this.config.get('MEDIA_WORKER_CONCURRENCY', { infer: true });
    const ioConcurrency = this.config.get('IO_WORKER_CONCURRENCY', { infer: true });
    const lockDuration = this.config.get('MEDIA_JOB_LOCK_MS', { infer: true });
    const stalledInterval = this.config.get('MEDIA_STALLED_INTERVAL_MS', { infer: true });

    this.mediaWorker = new Worker(
      MEDIA_QUEUE_NAME,
      async (job) => this.processMediaJob(job),
      {
        connection,
        concurrency: mediaConcurrency,
        lockDuration,
        stalledInterval,
      },
    );
    this.attachLogging(this.mediaWorker, MEDIA_QUEUE_NAME);

    this.transcribeWorker = new Worker(
      TRANSCRIBE_QUEUE_NAME,
      async (job) => this.processTranscribeJob(job),
      {
        connection,
        concurrency: Math.max(1, Math.min(2, ioConcurrency)),
        lockDuration: Math.max(lockDuration, 120_000),
        stalledInterval,
      },
    );
    this.attachLogging(this.transcribeWorker, TRANSCRIBE_QUEUE_NAME);
  }

  private attachLogging(worker: Worker, queueName: string): void {
    worker.on('completed', (job) => {
      this.logger.log(`[${queueName}] job ${job.name} ${job.id ?? ''} completed`);
    });
    worker.on('failed', (job, error) => {
      this.logger.warn(
        `[${queueName}] job ${job?.name ?? 'unknown'} ${job?.id ?? ''} failed: ${error.message}`,
      );
      void this.onFailed(job, error);
    });
    worker.on('error', (error) => {
      this.logger.debug(`[${queueName}] worker error: ${error.message}`);
    });
    this.logger.log(`Worker listening on queue "${queueName}"`);
  }

  private async onFailed(job: Job | undefined, error: Error): Promise<void> {
    if (!job || job.name === MEDIA_SCAN_JOB_NAME) return;
    if (isPermanentVideoError(error)) return; // already handled before throwing UnrecoverableError
    const attempts = job.opts.attempts ?? 1;
    if (job.attemptsMade >= attempts) {
      await this.pipeline.handleJobFailure(
        job.name,
        job.data as VideoJobBase,
        error,
        true,
      );
    }
  }

  private async processMediaJob(job: Job): Promise<void> {
    if (job.name === MEDIA_SCAN_JOB_NAME) {
      const data = job.data as MediaScanJobData;
      const result = await this.scanner.scanUpload(data.institutionId, data.uploadId);
      if (result.status === 'quarantined') {
        throw new Error(result.scanNote ?? 'Scanner unavailable; upload remains quarantined');
      }
      return;
    }
    await this.runVideoJob(job);
  }

  private async processTranscribeJob(job: Job): Promise<void> {
    if (job.name !== VIDEO_JOB_NAMES.transcribe) {
      throw new Error(`Unknown job "${job.name}" on queue ${TRANSCRIBE_QUEUE_NAME}`);
    }
    await this.runVideoJob(job);
  }

  private async runVideoJob(job: Job): Promise<void> {
    const onProgress = (percent: number): void => {
      void job.updateProgress(percent);
    };
    try {
      switch (job.name) {
        case VIDEO_JOB_NAMES.probe:
          await this.pipeline.processProbe(job.data as ProbeJobData, onProgress);
          break;
        case VIDEO_JOB_NAMES.transcodeChunk:
          await this.pipeline.processChunk(job.data as ChunkJobData, onProgress);
          break;
        case VIDEO_JOB_NAMES.finalizeRendition:
          await this.pipeline.processFinalizeRendition(job.data as RenditionJobData, onProgress);
          break;
        case VIDEO_JOB_NAMES.poster:
          await this.pipeline.processPoster(job.data as PosterJobData, onProgress);
          break;
        case VIDEO_JOB_NAMES.sprite:
          await this.pipeline.processSprite(job.data as SpriteJobData, onProgress);
          break;
        case VIDEO_JOB_NAMES.extractAudio:
          await this.pipeline.processExtractAudio(job.data as ExtractAudioJobData, onProgress);
          break;
        case VIDEO_JOB_NAMES.transcribe:
          await this.pipeline.processTranscribe(job.data as TranscribeJobData, onProgress);
          break;
        case VIDEO_JOB_NAMES.finalizeLesson:
          await this.pipeline.processFinalizeLesson(job.data as FinalizeLessonJobData, onProgress);
          break;
        default:
          throw new Error(`Unknown video job "${job.name}"`);
      }
    } catch (error) {
      if (isPermanentVideoError(error)) {
        await this.pipeline.handleJobFailure(
          job.name,
          job.data as VideoJobBase,
          error,
          true,
        );
        throw new UnrecoverableError(errorMessageOf(error));
      }
      throw error;
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.mediaWorker?.close();
    await this.transcribeWorker?.close();
  }
}

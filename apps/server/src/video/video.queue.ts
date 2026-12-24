import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { FlowProducer, Queue, type Job, type JobsOptions } from 'bullmq';
import type { RenditionName } from '@learnloop/db';
import type { Env } from '../config/env';
import { parseRedisConnectionOptions } from '../onboarding/onboarding.queue';
import {
  ALL_RENDITIONS,
  IO_QUEUE_NAME,
  MEDIA_QUEUE_NAME,
  NOTIFY_QUEUE_NAME,
  TRANSCRIBE_QUEUE_NAME,
  VIDEO_JOB_NAMES,
  VIDEO_QUEUES,
  audioJobId,
  finalizeLessonJobId,
  posterJobId,
  probeJobId,
  renditionJobId,
  spriteJobId,
  transcodeJobId,
  transcribeJobId,
  type VideoQueueName,
} from './video.constants';
import type { RenditionSpec } from './video.constants';

export type VideoJobData = Record<string, unknown> & {
  institutionId: string;
  lessonId: string;
  assetId: string;
  rendition?: RenditionName;
  chunkIndex?: number;
  correlationId?: string;
};

export interface PipelinePlanChunk {
  chunkIndex: number;
  startMs: number;
  endMs: number;
}

export interface PipelinePlanRendition {
  rendition: RenditionName;
  chunks: PipelinePlanChunk[];
}

/**
 * BullMQ queues and flow orchestration for Phase 3 (FR-3.11, FR-3.14).
 *
 * Queue layout (Module 3):
 *   media (1-2/worker) | transcribe | grading | ai | pdf | notify | io
 *
 * The video pipeline is modeled as one BullMQ Flow rooted at `finalize-lesson`:
 *   finalize-lesson
 *     ├─ finalize-rendition{360p} ─> transcode-chunk[...]   (progressive first)
 *     ├─ finalize-rendition{240p/720p/1080p} ─> transcode-chunk[...]
 *     ├─ poster
 *     ├─ sprite
 *     └─ transcribe-lesson ─> extract-audio
 *
 * Child job ids are deterministic (`transcode:{assetId}:{chunk}:{rendition}`),
 * so a worker crash/retry or duplicate enqueue never starts a second encode for
 * an already-committed chunk. Plan priority (enterprise/growth/starter) is set
 * on every job.
 */
@Injectable()
export class VideoQueueService implements OnModuleDestroy {
  private readonly logger = new Logger(VideoQueueService.name);
  private readonly connection: ReturnType<typeof parseRedisConnectionOptions>;
  private readonly queues = new Map<VideoQueueName, Queue<VideoJobData, unknown>>();
  private readonly flowProducer: FlowProducer;
  private readonly attempts: number;
  private readonly backoffMs: number;
  private readonly backoffJitter: number;

  constructor(config: ConfigService<Env, true>) {
    const redisUrl = config.get('REDIS_URL', { infer: true });
    this.connection = parseRedisConnectionOptions(redisUrl);
    this.attempts = config.get('VIDEO_PIPELINE_ATTEMPTS', { infer: true });
    this.backoffMs = config.get('VIDEO_JOB_BACKOFF_MS', { infer: true });
    this.backoffJitter = config.get('VIDEO_JOB_BACKOFF_JITTER', { infer: true });
    for (const name of VIDEO_QUEUES) {
      const queue = new Queue<VideoJobData, unknown>(name, { connection: this.connection });
      queue.on('error', (error: Error) => {
        this.logger.debug(`Queue "${name}" error: ${error.message}`);
      });
      this.queues.set(name, queue);
    }
    this.flowProducer = new FlowProducer({ connection: this.connection });
    this.flowProducer.on('error', (error: Error) => {
      this.logger.debug(`Flow producer error: ${error.message}`);
    });
  }

  queue(name: VideoQueueName): Queue<VideoJobData, unknown> {
    const queue = this.queues.get(name);
    if (!queue) throw new Error(`Unknown queue ${name}`);
    return queue;
  }

  get flow(): FlowProducer {
    return this.flowProducer;
  }

  private defaultOpts(priority: number, failParentOnFailure = false): JobsOptions {
    return {
      attempts: this.attempts,
      ...(failParentOnFailure ? { failParentOnFailure: true } : {}),
      backoff: {
        type: 'exponential',
        delay: this.backoffMs,
        jitter: this.backoffJitter,
      },
      priority: Math.max(1, Math.floor(priority)),
      removeOnComplete: { age: 86_400, count: 2_000 },
      removeOnFail: { age: 7 * 86_400, count: 2_000 },
    };
  }

  async enqueueProbe(
    data: { institutionId: string; lessonId: string; assetId: string; correlationId?: string },
    priority: number,
  ): Promise<void> {
    await this.queue(MEDIA_QUEUE_NAME).add(
      VIDEO_JOB_NAMES.probe,
      data,
      {
        ...this.defaultOpts(priority),
        jobId: probeJobId(data.assetId),
      },
    );
  }

  /** Creates the render/artefact/transcription flow after probing completes. */
  async enqueuePipelineFlow(
    data: { institutionId: string; lessonId: string; assetId: string; correlationId?: string },
    plan: {
      renditions: PipelinePlanRendition[];
      progressiveRendition: RenditionName;
      renditionsMetadata?: Array<RenditionSpec>;
    },
    priority: number,
  ): Promise<void> {
    const ordered = [...plan.renditions].sort((a, b) => {
      const aProg = a.rendition === plan.progressiveRendition ? 0 : 1;
      const bProg = b.rendition === plan.progressiveRendition ? 0 : 1;
      if (aProg !== bProg) return aProg - bProg;
      return ALL_RENDITIONS.indexOf(a.rendition) - ALL_RENDITIONS.indexOf(b.rendition);
    });

    const renditionNodes = ordered.map((renditionPlan) => {
      const isProgressive = renditionPlan.rendition === plan.progressiveRendition;
      const priorityForRung = isProgressive ? Math.max(1, priority - 1) : priority;
      return {
        name: VIDEO_JOB_NAMES.finalizeRendition,
        queueName: MEDIA_QUEUE_NAME,
        data: {
          ...data,
          rendition: renditionPlan.rendition,
        } satisfies VideoJobData,
        opts: {
          ...this.defaultOpts(priorityForRung, true),
          jobId: renditionJobId(data.assetId, renditionPlan.rendition),
        },
        children: renditionPlan.chunks.map((chunk) => ({
          name: VIDEO_JOB_NAMES.transcodeChunk,
          queueName: MEDIA_QUEUE_NAME,
          data: {
            ...data,
            rendition: renditionPlan.rendition,
            chunkIndex: chunk.chunkIndex,
          } satisfies VideoJobData,
          opts: {
            ...this.defaultOpts(priorityForRung, true),
            jobId: transcodeJobId(data.assetId, chunk.chunkIndex, renditionPlan.rendition),
          },
        })),
      };
    });

    const artifactNodes = [
      {
        name: VIDEO_JOB_NAMES.poster,
        queueName: MEDIA_QUEUE_NAME,
        data: { ...data } satisfies VideoJobData,
        opts: { ...this.defaultOpts(priority, true), jobId: posterJobId(data.assetId) },
      },
      {
        name: VIDEO_JOB_NAMES.sprite,
        queueName: MEDIA_QUEUE_NAME,
        data: { ...data } satisfies VideoJobData,
        opts: { ...this.defaultOpts(priority, true), jobId: spriteJobId(data.assetId) },
      },
      {
        name: VIDEO_JOB_NAMES.transcribe,
        queueName: TRANSCRIBE_QUEUE_NAME,
        data: { ...data } satisfies VideoJobData,
        opts: { ...this.defaultOpts(priority, true), jobId: transcribeJobId(data.assetId) },
        children: [
          {
            name: VIDEO_JOB_NAMES.extractAudio,
            queueName: MEDIA_QUEUE_NAME,
            data: { ...data } satisfies VideoJobData,
            opts: { ...this.defaultOpts(priority, true), jobId: audioJobId(data.assetId) },
          },
        ],
      },
    ];

    await this.flowProducer.add({
      name: VIDEO_JOB_NAMES.finalizeLesson,
      queueName: MEDIA_QUEUE_NAME,
      data: { ...data } satisfies VideoJobData,
      opts: { ...this.defaultOpts(priority), jobId: finalizeLessonJobId(data.assetId) },
      children: [...renditionNodes, ...artifactNodes] as never,
    });
  }

  async getJob(queueName: VideoQueueName, jobId: string): Promise<Job<VideoJobData, unknown> | undefined> {
    return this.queue(queueName).getJob(jobId);
  }

  /**
   * Removes finished/failed/queued jobs for a lesson across queues so an admin
   * retry can re-add the deterministic job ids. Active jobs are left to finish.
   */
  async removeLessonJobs(lessonId: string): Promise<number> {
    let removed = 0;
    for (const queueName of [MEDIA_QUEUE_NAME, TRANSCRIBE_QUEUE_NAME, NOTIFY_QUEUE_NAME, IO_QUEUE_NAME] as const) {
      const queue = this.queue(queueName);
      const jobs = await queue.getJobs(
        ['waiting', 'delayed', 'failed', 'completed', 'waiting-children', 'prioritized'],
        0,
        5_000,
      );
      for (const job of jobs) {
        if (job.data?.lessonId !== lessonId) continue;
        try {
          await job.remove();
          removed += 1;
        } catch (error) {
          this.logger.debug(
            `Could not remove job ${job.id} for lesson ${lessonId}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
    }
    return removed;
  }

  async onModuleDestroy(): Promise<void> {
    await this.flowProducer.close();
    for (const queue of this.queues.values()) {
      await queue.close();
    }
  }
}

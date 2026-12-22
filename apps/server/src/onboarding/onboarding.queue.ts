import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Queue, type ConnectionOptions, type Job } from 'bullmq';
import type { Env } from '../config/env';
import {
  ONBOARDING_QUEUE,
  type OnboardingJobData,
  type OnboardingResult,
} from './onboarding.constants';

/**
 * Converts REDIS_URL into BullMQ/ioredis connection options. BullMQ forces
 * `maxRetriesPerRequest: null` on blocking connections internally; setting it
 * here too keeps the queue and worker on the same reconnection semantics.
 */
export function parseRedisConnectionOptions(redisUrl: string): ConnectionOptions {
  const url = new URL(redisUrl);
  if (url.protocol !== 'redis:' && url.protocol !== 'rediss:') {
    throw new Error('REDIS_URL must use the redis:// or rediss:// scheme');
  }
  const dbSegment = url.pathname.replace(/^\//, '');
  const db = dbSegment.length > 0 ? Number(dbSegment) : undefined;
  if (db !== undefined && (!Number.isInteger(db) || db < 0)) {
    throw new Error('REDIS_URL has an invalid database index');
  }
  return {
    host: url.hostname,
    port: url.port ? Number(url.port) : 6379,
    ...(url.username ? { username: decodeURIComponent(url.username) } : {}),
    ...(url.password ? { password: decodeURIComponent(url.password) } : {}),
    ...(db !== undefined ? { db } : {}),
    ...(url.protocol === 'rediss:' ? { tls: {} } : {}),
    maxRetriesPerRequest: null,
  };
}

/** Typed BullMQ handle for the `io` queue (FR-1.5). */
@Injectable()
export class OnboardingQueueService implements OnModuleDestroy {
  private readonly logger = new Logger(OnboardingQueueService.name);
  private readonly queue: Queue<OnboardingJobData, OnboardingResult>;

  constructor(config: ConfigService<Env, true>) {
    const connection = parseRedisConnectionOptions(config.get('REDIS_URL', { infer: true }));
    this.queue = new Queue<OnboardingJobData, OnboardingResult>(ONBOARDING_QUEUE, {
      connection,
      defaultJobOptions: {
        attempts: 1,
        removeOnComplete: { age: 7 * 86_400, count: 1_000 },
        removeOnFail: { age: 7 * 86_400, count: 1_000 },
      },
    });
    this.queue.on('error', (error: Error) => {
      this.logger.debug(`Onboarding queue error: ${error.message}`);
    });
  }

  async add(data: OnboardingJobData): Promise<void> {
    await this.queue.add('onboarding', data, { jobId: data.jobId });
  }

  async getJob(jobId: string): Promise<Job<OnboardingJobData, OnboardingResult> | undefined> {
    return this.queue.getJob(jobId);
  }

  /** Used by verification scripts to wait for a queued job to finish. */
  get raw(): Queue<OnboardingJobData, OnboardingResult> {
    return this.queue;
  }

  async onModuleDestroy(): Promise<void> {
    await this.queue.close();
  }
}

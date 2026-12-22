import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  PayloadTooLargeException,
  ServiceUnavailableException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import type { Job } from 'bullmq';
import { RateLimitService } from '../redis/rate-limit.service';
import { RedisService } from '../redis/redis.service';
import {
  ONBOARDING_FILE_PREFIX,
  ONBOARDING_FILE_TTL_SECONDS,
  ONBOARDING_MAX_FILE_BYTES,
  ONBOARDING_REPORT_PREFIX,
  type OnboardingJobData,
  type OnboardingResult,
} from './onboarding.constants';
import { OnboardingQueueService } from './onboarding.queue';

const JOB_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALLOWED_EXTENSIONS = new Set(['csv', 'xlsx']);

export interface UploadedOnboardingFile {
  originalname: string;
  size: number;
  buffer?: Buffer;
}

export interface OnboardingJobStatus {
  jobId: string;
  state: string;
  progress: unknown;
  result?: OnboardingResult;
  error?: string;
}

export interface OnboardingErrorReport {
  csv: string;
  filename: string;
}

@Injectable()
export class OnboardingService {
  constructor(
    private readonly queue: OnboardingQueueService,
    private readonly redis: RedisService,
    private readonly rateLimit: RateLimitService,
  ) {}

  /**
   * Accepts a CSV/XLSX upload, stores the bytes in Redis (24 h TTL, never on
   * local disk so API replicas can be stateless) and enqueues the `io` job.
   */
  async startUpload(
    userId: string,
    institutionId: string,
    file: UploadedOnboardingFile | undefined,
  ): Promise<{ jobId: string; status: 'queued' }> {
    await this.rateLimit.assert(`onboarding:upload:user:${userId}`, 20, 3_600);

    if (!file || !file.buffer || file.size === 0) {
      throw new BadRequestException({
        title: 'Bad Request',
        detail: 'Attach a non-empty .csv or .xlsx file in the "file" field.',
        code: 'file_required',
      });
    }
    const filename = (file.originalname || 'students').trim();
    const extension = filename.toLowerCase().split('.').pop() ?? '';
    if (!ALLOWED_EXTENSIONS.has(extension)) {
      throw new UnsupportedMediaTypeException({
        title: 'Unsupported Media Type',
        detail: 'Unsupported file type. Upload a .csv or .xlsx file.',
        code: 'unsupported_file_type',
      });
    }
    if (file.buffer.length > ONBOARDING_MAX_FILE_BYTES) {
      throw new PayloadTooLargeException({
        title: 'Payload Too Large',
        detail: `The file exceeds the ${Math.floor(ONBOARDING_MAX_FILE_BYTES / (1024 * 1024))} MB upload limit.`,
        code: 'file_too_large',
      });
    }

    const jobId = randomUUID();
    const fileKey = `${ONBOARDING_FILE_PREFIX}${jobId}`;
    let client: Awaited<ReturnType<RedisService['getReadyClient']>>;
    try {
      client = await this.redis.getReadyClient();
      await client.set(
        fileKey,
        JSON.stringify({ filename, contentBase64: file.buffer.toString('base64') }),
        'EX',
        ONBOARDING_FILE_TTL_SECONDS,
      );
    } catch {
      throw new ServiceUnavailableException({
        title: 'Service Unavailable',
        detail: 'Onboarding storage is temporarily unavailable.',
        code: 'queue_unavailable',
      });
    }

    try {
      await this.queue.add({ jobId, institutionId, userId, filename });
    } catch {
      await client.del(fileKey).catch(() => undefined);
      throw new ServiceUnavailableException({
        title: 'Service Unavailable',
        detail: 'Onboarding queue is temporarily unavailable.',
        code: 'queue_unavailable',
      });
    }

    return { jobId, status: 'queued' };
  }

  async getJobStatus(institutionId: string, jobId: string): Promise<OnboardingJobStatus> {
    const job = await this.loadOwnedJob(institutionId, jobId);
    const state = await job.getState();
    const status: OnboardingJobStatus = {
      jobId: String(job.id),
      state,
      progress: job.progress ?? null,
    };
    if (state === 'completed') {
      status.result = job.returnvalue as OnboardingResult;
    } else if (state === 'failed') {
      status.error = job.failedReason || 'Onboarding job failed';
    }
    return status;
  }

  async getErrorReport(institutionId: string, jobId: string): Promise<OnboardingErrorReport> {
    const job = await this.loadOwnedJob(institutionId, jobId);
    const state = await job.getState();
    if (state !== 'completed' && state !== 'failed') {
      throw new ConflictException({
        title: 'Conflict',
        detail: 'The onboarding job has not finished yet.',
        code: 'job_not_finished',
      });
    }
    const client = await this.redis.getReadyClient();
    const csv = await client.get(`${ONBOARDING_REPORT_PREFIX}${jobId}`);
    if (csv === null) {
      throw new NotFoundException({
        title: 'Not Found',
        detail: 'No error report is available for this job (it may have expired).',
        code: 'report_not_found',
      });
    }
    return { csv, filename: `onboarding-errors-${jobId}.csv` };
  }

  private async loadOwnedJob(
    institutionId: string,
    jobId: string,
  ): Promise<Job<OnboardingJobData, OnboardingResult>> {
    if (!JOB_ID_PATTERN.test(jobId)) {
      throw new NotFoundException('Onboarding job not found');
    }
    const job = await this.queue.getJob(jobId);
    // Another tenant's job is reported as missing rather than forbidden so job
    // ids cannot be probed across institutions.
    if (!job || job.data.institutionId !== institutionId) {
      throw new NotFoundException('Onboarding job not found');
    }
    return job;
  }
}

import { Injectable, Logger } from '@nestjs/common';
import { RedisService } from '../redis/redis.service';
import {
  progressChannel,
  progressEventsKey,
  progressLatestKey,
  type ProgressEvent,
} from './video.constants';

const THROTTLE_WINDOW_MS = 250; // 4 progress events/second/lesson
const LATEST_TTL_SECONDS = 24 * 3600;
const EVENTS_MAX = 200;

/**
 * Publishes lesson processing progress to Redis (FR-3.10) with a distributed
 * 4 events/second throttle per lesson. Workers never hold sockets: Phase 6's
 * gateway subscribes to `progressChannel(lessonId)` and forwards the
 * `{ stage, percent }` payload to the lesson's room, while the REST progress
 * endpoint reads the latest snapshot/event list from Redis.
 */
@Injectable()
export class VideoProgressService {
  private readonly logger = new Logger(VideoProgressService.name);

  constructor(private readonly redis: RedisService) {}

  async publish(event: {
    institutionId: string;
    lessonId: string;
    stage: string;
    percent: number;
    force?: boolean;
    correlationId?: string;
  }): Promise<boolean> {
    const percent = Math.max(0, Math.min(100, Math.round(event.percent)));
    try {
      const client = await this.redis.getReadyClient();
      if (!event.force) {
        const key = `learnloop:video:progress:throttle:${event.lessonId}`;
        const acquired = await client.set(key, '1', 'PX', THROTTLE_WINDOW_MS, 'NX');
        if (acquired !== 'OK') return false;
      }
      const payload: ProgressEvent = {
        lessonId: event.lessonId,
        institutionId: event.institutionId,
        stage: event.stage,
        percent,
        ...(event.correlationId ? { correlationId: event.correlationId } : {}),
        at: new Date().toISOString(),
      };
      const serialized = JSON.stringify(payload);
      const eventsKey = progressEventsKey(event.lessonId);
      const pipeline = client.multi();
      pipeline.set(progressLatestKey(event.lessonId), serialized, 'EX', LATEST_TTL_SECONDS);
      pipeline.lpush(eventsKey, serialized);
      pipeline.ltrim(eventsKey, 0, EVENTS_MAX - 1);
      pipeline.expire(eventsKey, LATEST_TTL_SECONDS);
      pipeline.publish(progressChannel(event.lessonId), serialized);
      await pipeline.exec();
      return true;
    } catch (error) {
      // Progress fan-out is observability, not correctness: never fail a job
      // because the pub/sub write failed.
      this.logger.debug(
        `Could not publish progress for lesson ${event.lessonId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return false;
    }
  }

  async getLatest(lessonId: string): Promise<ProgressEvent | null> {
    try {
      const client = await this.redis.getReadyClient();
      const raw = await client.get(progressLatestKey(lessonId));
      return raw ? (JSON.parse(raw) as ProgressEvent) : null;
    } catch {
      return null;
    }
  }

  async getEvents(lessonId: string, limit = 50): Promise<ProgressEvent[]> {
    try {
      const client = await this.redis.getReadyClient();
      const rows = await client.lrange(progressEventsKey(lessonId), 0, Math.max(0, limit - 1));
      return rows
        .map((raw) => {
          try {
            return JSON.parse(raw) as ProgressEvent;
          } catch {
            return null;
          }
        })
        .filter((row): row is ProgressEvent => row !== null)
        .reverse();
    } catch {
      return [];
    }
  }
}

import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Redis } from 'ioredis';
import type { Env } from '../config/env';

/**
 * Shared Redis client (cache, rate limits, pub/sub, BullMQ connection options).
 * Connects lazily so the API can boot while Redis is still starting; readiness
 * is reported through `ping()`.
 */
@Injectable()
export class RedisService implements OnModuleDestroy {
  private readonly logger = new Logger(RedisService.name);
  private readonly client: Redis;

  constructor(config: ConfigService<Env, true>) {
    this.client = new Redis(config.get('REDIS_URL', { infer: true }), {
      lazyConnect: true,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      connectTimeout: 2_000,
      retryStrategy: (times) => Math.min(times * 500, 5_000),
    });
    // ioredis emits 'error' on every failed reconnect attempt; without a listener
    // Node would treat it as an unhandled error event and crash the process.
    this.client.on('error', (error: Error) => {
      this.logger.debug(`Redis connection issue: ${error.message}`);
    });
  }

  /** Underlying client for feature modules (rate limits, caches, sockets, queues). */
  getClient(): Redis {
    return this.client;
  }

  /**
   * Client guaranteed to be connected (or connects lazily). Throws when Redis is
   * down so callers can decide fail-open vs fail-closed behaviour.
   */
  async getReadyClient(): Promise<Redis> {
    if (this.client.status === 'wait') {
      await this.client.connect();
    }
    if (this.client.status !== 'ready') {
      throw new Error(`Redis connection is not ready (status: ${this.client.status})`);
    }
    return this.client;
  }

  async ping(): Promise<boolean> {
    try {
      const client = await this.getReadyClient();
      return (await client.ping()) === 'PONG';
    } catch (error) {
      this.logger.debug(
        `Redis ping failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.client.disconnect();
  }
}

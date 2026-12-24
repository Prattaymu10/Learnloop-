import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env';
import { RedisService } from '../redis/redis.service';
import { tenantLeaseKey } from './video.constants';
import { RetryableVideoError } from './video.errors';

const ACQUIRE_SCRIPT = `
local key = KEYS[1]
local maxKey = KEYS[2]
local now = tonumber(ARGV[1])
local token = ARGV[2]
local cap = tonumber(ARGV[3])
local lease = tonumber(ARGV[4])
redis.call('ZREMRANGEBYSCORE', key, '-inf', now)
local count = redis.call('ZCARD', key)
if count < cap then
  redis.call('ZADD', key, now + lease, token)
  local active = count + 1
  local current = tonumber(redis.call('GET', maxKey) or '0')
  if active > current then
    redis.call('SET', maxKey, tostring(active), 'EX', 3600)
  end
  redis.call('EXPIRE', key, 3600)
  return 1
end
return 0
`;

const RENEW_SCRIPT = `
if redis.call('ZSCORE', KEYS[1], ARGV[1]) then
  redis.call('ZADD', KEYS[1], tonumber(ARGV[2]), ARGV[1])
  return 1
end
return 0
`;

const RELEASE_SCRIPT = `
return redis.call('ZREM', KEYS[1], ARGV[1])
`;

function maxActiveKey(institutionId: string): string {
  return `learnloop:video:tenant:${institutionId}:max_active`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Per-tenant transitive concurrency limiter (FR-3.10 fairness).
 *
 * Transcoding variants are CPU-bound, so a single institution uploading several
 * lectures must not starve others. Each active CPU-heavy chunk holds a lease in
 * a Redis sorted set keyed by tenant; leases expire automatically if a worker is
 * killed (crash-safe) and are renewed while the job runs. BullMQ plan priority
 * picks which tenant's job starts next; this limiter caps how many run at once.
 */
@Injectable()
export class TenantConcurrencyLimiter {
  private readonly cap: number;
  private readonly leaseMs = 30_000;

  constructor(
    private readonly redis: RedisService,
    config: ConfigService<Env, true>,
  ) {
    this.cap = config.get('TENANT_TRANSCODE_CONCURRENCY', { infer: true });
  }

  private async tryAcquire(institutionId: string, token: string): Promise<boolean> {
    const client = await this.redis.getReadyClient();
    const result = (await client.eval(
      ACQUIRE_SCRIPT,
      2,
      tenantLeaseKey(institutionId),
      maxActiveKey(institutionId),
      String(Date.now()),
      token,
      String(this.cap),
      String(this.leaseMs),
    )) as number;
    return Number(result) === 1;
  }

  /**
   * Acquires a lease for a chunk job, waiting for another tenant's slot to free
   * up. Returns a release function that also stops the renewal timer.
   */
  async acquire(
    institutionId: string,
    options: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<() => Promise<void>> {
    const token = randomUUID();
    const deadline = Date.now() + (options.timeoutMs ?? 120_000);
    let acquired = false;
    let lastError: unknown;
    while (!acquired) {
      if (options.signal?.aborted) {
        throw new RetryableVideoError('transcode_failed', 'Tenant lease wait aborted');
      }
      try {
        acquired = await this.tryAcquire(institutionId, token);
        lastError = undefined;
      } catch (error) {
        lastError = error;
      }
      if (acquired) break;
      if (Date.now() >= deadline) {
        throw new RetryableVideoError(
          'transcode_failed',
          lastError instanceof Error
            ? `Per-tenant transcode cap wait failed: ${lastError.message}`
            : `Per-tenant concurrency cap (${this.cap}) saturated`,
        );
      }
      await sleep(150);
    }

    const renew = setInterval(() => {
      void (async () => {
        try {
          const client = await this.redis.getReadyClient();
          await client.eval(
            RENEW_SCRIPT,
            1,
            tenantLeaseKey(institutionId),
            token,
            String(Date.now() + this.leaseMs),
          );
        } catch {
          // Lease expiry is the crash-safety fallback; renewal resumes next tick.
        }
      })();
    }, this.leaseMs / 3);
    renew.unref?.();

    let released = false;
    return async () => {
      if (released) return;
      released = true;
      clearInterval(renew);
      try {
        const client = await this.redis.getReadyClient();
        await client.eval(RELEASE_SCRIPT, 1, tenantLeaseKey(institutionId), token);
      } catch {
        // Lease expires on its own if Redis is momentarily unreachable.
      }
    };
  }

  async activeCount(institutionId: string): Promise<number> {
    try {
      const client = await this.redis.getReadyClient();
      await client.zremrangebyscore(tenantLeaseKey(institutionId), '-inf', Date.now());
      return await client.zcard(tenantLeaseKey(institutionId));
    } catch {
      return 0;
    }
  }

  async maxActiveObserved(institutionId: string): Promise<number> {
    try {
      const client = await this.redis.getReadyClient();
      const raw = await client.get(maxActiveKey(institutionId));
      return raw ? Number(raw) : 0;
    } catch {
      return 0;
    }
  }
}

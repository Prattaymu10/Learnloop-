import { Controller, Get, Res } from '@nestjs/common';
import {
  ApiOkResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { Response } from 'express';
import { DatabaseService } from '../database/database.service';
import { RedisService } from '../redis/redis.service';

@ApiTags('health')
@Controller('health')
export class HealthController {
  private readonly startedAt = Date.now();

  constructor(
    private readonly database: DatabaseService,
    private readonly redis: RedisService,
  ) {}

  @Get('live')
  @ApiOperation({ summary: 'Liveness probe — the process is running' })
  @ApiOkResponse({ description: 'Process is alive' })
  live() {
    return {
      status: 'ok',
      service: 'learnloop-api',
      uptimeSeconds: Math.round((Date.now() - this.startedAt) / 1000),
      timestamp: new Date().toISOString(),
    };
  }

  @Get('ready')
  @ApiOperation({ summary: 'Readiness probe — Postgres and Redis are reachable' })
  @ApiOkResponse({ description: 'Process is ready to serve traffic' })
  @ApiServiceUnavailableResponse({ description: 'At least one dependency is unavailable' })
  async ready(@Res({ passthrough: true }) res: Response) {
    const [postgres, redis] = await Promise.all([this.database.ping(), this.redis.ping()]);
    const ok = postgres && redis;

    res.status(ok ? 200 : 503);
    return {
      status: ok ? 'ok' : 'error',
      service: 'learnloop-api',
      checks: {
        postgres: postgres ? 'ok' : 'fail',
        redis: redis ? 'ok' : 'fail',
      },
      timestamp: new Date().toISOString(),
    };
  }
}

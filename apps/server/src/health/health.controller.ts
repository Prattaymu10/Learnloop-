import { Controller, Get } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';

@ApiTags('health')
@Controller('health')
export class HealthController {
  private readonly startedAt = Date.now();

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

  /**
   * Readiness probe. Dependency checks (Postgres, Redis) are added in Phase 1
   * when the Database and Redis modules are wired into the API.
   */
  @Get('ready')
  @ApiOperation({ summary: 'Readiness probe — the process can serve traffic' })
  @ApiOkResponse({ description: 'Process is ready' })
  ready() {
    return {
      status: 'ok',
      service: 'learnloop-api',
      checks: { process: 'ok' },
      timestamp: new Date().toISOString(),
    };
  }
}

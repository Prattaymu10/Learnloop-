import { Body, Controller, HttpCode, HttpStatus, Post, Req, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { CurrentUser } from '../auth/current-user.decorator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import type { TokenClaims } from '../auth/token.service';
import { assertAllowedOrigin } from '../common/origin';
import { parseInput } from '../common/validation';
import type { Env } from '../config/env';
import { RateLimit } from '../redis/rate-limit.decorator';
import { RateLimitGuard } from '../redis/rate-limit.guard';
import { ImpersonationService } from './impersonation.service';
import { endImpersonationSchema, impersonateSchema } from './operator.schemas';

@ApiTags('operator')
@ApiBearerAuth()
@Controller('operator')
export class OperatorController {
  constructor(
    private readonly impersonation: ImpersonationService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  @Post('impersonate')
  @UseGuards(JwtAuthGuard, RateLimitGuard)
  @RateLimit('impersonationStartPerAdmin')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Platform super admin starts a 30-minute audited impersonation session (FR-1.11)',
  })
  async start(@CurrentUser() user: TokenClaims, @Body() body: unknown, @Req() req: Request) {
    assertAllowedOrigin(req, this.config.get('WEB_ORIGIN', { infer: true }));
    const input = parseInput(impersonateSchema, body);
    return this.impersonation.start(user, input, {
      ip: req.ip,
      userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : undefined,
    });
  }

  @Post('impersonate/end')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'End an impersonation session with the impersonation token (or the admin token + sessionId/institutionId)',
  })
  async end(@CurrentUser() user: TokenClaims, @Body() body: unknown, @Req() req: Request) {
    assertAllowedOrigin(req, this.config.get('WEB_ORIGIN', { infer: true }));
    const input = parseInput(endImpersonationSchema, body);
    return this.impersonation.end(user, input, {
      ip: req.ip,
      userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : undefined,
    });
  }
}

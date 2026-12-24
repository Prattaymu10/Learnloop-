import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Post,
  Put,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import type { Readable } from 'node:stream';
import { CurrentUser } from '../auth/current-user.decorator';
import { InstitutionGuard } from '../auth/institution.guard';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import type { TokenClaims } from '../auth/token.service';
import { parseInput } from '../common/validation';
import { CurrentSubject } from '../permissions/current-subject.decorator';
import { RequirePermission } from '../permissions/require-permission.decorator';
import type { PolicySubject } from '../permissions/policy.types';
import { startUploadSchema } from './media.schemas';
import { MediaService } from './media.service';

/**
 * Resumable chunked upload API (Phase 2, Module 2):
 *   POST   /uploads                       start session + reserve quota
 *   GET    /uploads/:id                   session progress + scan status
 *   PUT    /uploads/:id/chunks/:index     stream one 8 MB chunk (octet-stream)
 *   POST   /uploads/:id/complete          assemble, verify SHA/magic, scan
 *   DELETE /uploads/:id                   abort and release quota
 */
const UPLOAD_PERMISSIONS = { anyOf: ['submission:create' as const] };

@ApiTags('uploads')
@ApiBearerAuth()
@Controller()
@UseGuards(JwtAuthGuard, InstitutionGuard)
export class UploadsController {
  constructor(private readonly media: MediaService) {}

  @Post('uploads')
  @RequirePermission('content:upload', UPLOAD_PERMISSIONS)
  @ApiOperation({ summary: 'Start a resumable chunked upload and reserve storage quota' })
  async startUpload(
    @CurrentUser() user: TokenClaims,
    @CurrentSubject() subject: PolicySubject,
    @Body() body: unknown,
  ) {
    return this.media.startUpload(
      user.inst as string,
      user.sub,
      subject,
      parseInput(startUploadSchema, body),
    );
  }

  @Get('uploads/:id')
  @RequirePermission('content:upload', UPLOAD_PERMISSIONS)
  @ApiOperation({ summary: 'Get upload session progress and completed upload scan status' })
  async uploadStatus(
    @CurrentUser() user: TokenClaims,
    @CurrentSubject() subject: PolicySubject,
    @Param('id') id: string,
  ) {
    return this.media.getUploadStatus(user.inst as string, user.sub, subject, id);
  }

  @Put('uploads/:id/chunks/:index')
  @RequirePermission('content:upload', UPLOAD_PERMISSIONS)
  @ApiOperation({ summary: 'Stream one chunk (application/octet-stream) into the upload session' })
  async uploadChunk(
    @CurrentUser() user: TokenClaims,
    @CurrentSubject() subject: PolicySubject,
    @Param('id') id: string,
    @Param('index', ParseIntPipe) index: number,
    @Req() req: Request,
  ) {
    return this.media.uploadChunk(
      user.inst as string,
      user.sub,
      subject,
      id,
      index,
      req as unknown as Readable,
    );
  }

  @Post('uploads/:id/complete')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('content:upload', UPLOAD_PERMISSIONS)
  @ApiOperation({ summary: 'Finalize upload, validate magic bytes/SHA-256 and run quarantine scan' })
  async completeUpload(
    @CurrentUser() user: TokenClaims,
    @CurrentSubject() subject: PolicySubject,
    @Param('id') id: string,
  ) {
    return this.media.completeUpload(user.inst as string, user.sub, subject, id);
  }

  @Delete('uploads/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('content:upload', UPLOAD_PERMISSIONS)
  @ApiOperation({ summary: 'Abort an open upload session and release its quota reservation' })
  async abortUpload(
    @CurrentUser() user: TokenClaims,
    @CurrentSubject() subject: PolicySubject,
    @Param('id') id: string,
  ): Promise<void> {
    await this.media.abortUpload(user.inst as string, user.sub, subject, id);
  }

  @Get('storage/quota')
  @RequirePermission('content:view')
  @ApiOperation({ summary: 'Current institution storage quota usage and reservations' })
  async quota(@CurrentUser() user: TokenClaims) {
    return this.media.quotaSummary(user.inst as string);
  }
}

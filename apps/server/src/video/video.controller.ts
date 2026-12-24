import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../auth/current-user.decorator';
import { InstitutionGuard } from '../auth/institution.guard';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import type { TokenClaims } from '../auth/token.service';
import { parseInput } from '../common/validation';
import { CurrentSubject } from '../permissions/current-subject.decorator';
import { RequirePermission } from '../permissions/require-permission.decorator';
import type { PolicySubject } from '../permissions/policy.types';
import { createLessonSchema } from './video.schemas';
import { VideoService } from './video.service';

@ApiTags('lessons')
@ApiBearerAuth()
@Controller('lessons')
@UseGuards(JwtAuthGuard, InstitutionGuard)
export class VideoController {
  constructor(private readonly video: VideoService) {}

  @Post()
  @RequirePermission('content:upload')
  @ApiOperation({
    summary: 'Create a video lesson and open its resumable upload session (uploading state)',
  })
  async createLesson(
    @CurrentUser() user: TokenClaims,
    @CurrentSubject() subject: PolicySubject,
    @Body() body: unknown,
  ) {
    return this.video.createLesson(
      user.inst as string,
      user.sub,
      subject,
      parseInput(createLessonSchema, body),
    );
  }

  @Get()
  @RequirePermission('content:view')
  @ApiOperation({ summary: 'List visible video lessons (students: playable/ready only)' })
  async listLessons(
    @CurrentUser() user: TokenClaims,
    @CurrentSubject() subject: PolicySubject,
    @Query('sectionId') sectionId?: string,
  ) {
    return {
      lessons: await this.video.listLessons(user.inst as string, subject, {
        ...(sectionId ? { sectionId } : {}),
      }),
    };
  }

  @Get(':id')
  @RequirePermission('content:view')
  async getLesson(
    @CurrentUser() user: TokenClaims,
    @CurrentSubject() subject: PolicySubject,
    @Param('id') id: string,
  ) {
    return this.video.getLesson(user.inst as string, subject, id);
  }

  @Get(':id/progress')
  @RequirePermission('content:view')
  @ApiOperation({
    summary: 'Poll lesson processing progress {stage, percent} and recent progress events',
  })
  async getProgress(
    @CurrentUser() user: TokenClaims,
    @CurrentSubject() subject: PolicySubject,
    @Param('id') id: string,
  ) {
    return this.video.getProgress(user.inst as string, subject, id);
  }

  @Get(':id/playback')
  @RequirePermission('content:view')
  @ApiOperation({
    summary:
      'Issue a short-lived playback token after enrollment/ABAC check; returns signed HLS entry URLs',
  })
  async getPlayback(
    @CurrentUser() user: TokenClaims,
    @CurrentSubject() subject: PolicySubject,
    @Param('id') id: string,
  ) {
    return this.video.createPlaybackSession(user.inst as string, subject, id);
  }
}

@ApiTags('admin-video')
@ApiBearerAuth()
@Controller('admin/video')
@UseGuards(JwtAuthGuard, InstitutionGuard)
export class AdminVideoController {
  constructor(private readonly video: VideoService) {}

  @Get('issues')
  @RequirePermission('content:upload')
  @ApiOperation({ summary: 'List lesson processing issues (failed lessons/chunks/renditions/transcripts)' })
  async listIssues(
    @CurrentUser() user: TokenClaims,
    @CurrentSubject() subject: PolicySubject,
  ) {
    return this.video.listIssues(user.inst as string, subject);
  }

  @Post('issues/:lessonId/retry')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('content:upload')
  @ApiOperation({ summary: 'Retry a failed lesson pipeline idempotently (unfinished chunks only)' })
  async retryLesson(
    @CurrentUser() user: TokenClaims,
    @CurrentSubject() subject: PolicySubject,
    @Param('lessonId') lessonId: string,
  ) {
    return this.video.retryLesson(user.inst as string, user.sub, subject, lessonId);
  }

  @Post('issues/:lessonId/discard')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('content:upload')
  @ApiOperation({ summary: 'Discard a failed lesson, cancel its jobs and release source storage' })
  async discardLesson(
    @CurrentUser() user: TokenClaims,
    @CurrentSubject() subject: PolicySubject,
    @Param('lessonId') lessonId: string,
  ) {
    return this.video.discardLesson(user.inst as string, user.sub, subject, lessonId);
  }
}

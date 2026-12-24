import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { MediaModule } from '../media/media.module';
import { FfmpegRunner } from './ffmpeg.runner';
import { PlaybackController } from './playback.controller';
import { TenantConcurrencyLimiter } from './tenant.limiter';
import { AdminVideoController, VideoController } from './video.controller';
import { VideoPipelineService } from './video.pipeline.service';
import { VideoProgressService } from './video.progress.service';
import { VideoQueueService } from './video.queue';
import { VideoService } from './video.service';

/**
 * Video pipeline & background jobs module (Phase 3, Modules 2 & 3):
 * lesson upload orchestration, ffprobe/GOP chunk planning, HLS transcodes,
 * thumbnails/sprite, Whisper captions, protected playback and admin retry UI.
 */
@Module({
  imports: [AuthModule, MediaModule],
  controllers: [VideoController, AdminVideoController, PlaybackController],
  providers: [
    FfmpegRunner,
    TenantConcurrencyLimiter,
    VideoProgressService,
    VideoQueueService,
    VideoPipelineService,
    VideoService,
  ],
  exports: [
    FfmpegRunner,
    TenantConcurrencyLimiter,
    VideoProgressService,
    VideoQueueService,
    VideoPipelineService,
    VideoService,
  ],
})
export class VideoModule {}

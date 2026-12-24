import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { MaterialsController } from './materials.controller';
import { MediaLifecycleRegistry } from './media-lifecycle';
import { MediaQueueService } from './media.queue';
import { MediaScanService } from './media-scan.service';
import { MediaService } from './media.service';
import { StorageHousekeepingService } from './storage-housekeeping.service';
import { UploadsController } from './uploads.controller';

/**
 * Media module (Phase 2, Module 2): chunked uploads, magic-byte validation,
 * quarantine scanning/promotion, content-addressable blobs, materials and
 * storage housekeeping.
 */
@Module({
  imports: [AuthModule],
  controllers: [UploadsController, MaterialsController],
  providers: [
    MediaService,
    MediaScanService,
    MediaQueueService,
    MediaLifecycleRegistry,
    StorageHousekeepingService,
  ],
  exports: [
    MediaService,
    MediaScanService,
    MediaQueueService,
    MediaLifecycleRegistry,
    StorageHousekeepingService,
  ],
})
export class MediaModule {}

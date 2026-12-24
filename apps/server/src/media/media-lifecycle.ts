import { Injectable, Logger } from '@nestjs/common';
import type { uploads } from '@learnloop/db';

/**
 * Domain lifecycle hooks for uploads (Phase 2 -> Phase 3 decoupling).
 *
 * The media module owns quarantine scanning but knows nothing about video
 * lessons. Phase 3's video module registers a listener on this registry so an
 * upload linked to a lesson drives the lesson state machine
 * (uploading -> quarantined -> processing/infected/failed). Keeping the
 * dependency inverted avoids a MediaModule <-> VideoModule cycle.
 */
export type UploadLifecyclePhase = 'quarantined' | 'clean' | 'infected' | 'rejected';

export interface UploadLifecycleEvent {
  phase: UploadLifecyclePhase;
  institutionId: string;
  uploadSessionId?: string | null;
  uploadId?: string | null;
  upload?: typeof uploads.$inferSelect;
  note?: string;
  correlationId?: string;
}

export type UploadLifecycleListener = (event: UploadLifecycleEvent) => Promise<void> | void;

@Injectable()
export class MediaLifecycleRegistry {
  private readonly logger = new Logger(MediaLifecycleRegistry.name);
  private listener?: UploadLifecycleListener;

  register(listener: UploadLifecycleListener): void {
    this.listener = listener;
  }

  async notify(event: UploadLifecycleEvent): Promise<void> {
    if (!this.listener) return;
    try {
      await this.listener(event);
    } catch (error) {
      // A hook failure must not corrupt the upload/scan state; the lesson is
      // recoverable via the admin processing-issues page and audit log.
      this.logger.error(
        `Upload lifecycle listener failed (${event.phase}): ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}

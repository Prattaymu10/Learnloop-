import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  lessonMaterials,
  storageBlobs,
  uploadSessions,
  uploads,
} from '@learnloop/db';
import { and, eq, isNotNull, lte, sql } from 'drizzle-orm';
import type { Env } from '../config/env';
import { AuditService } from '../audit/audit.service';
import { DatabaseService } from '../database/database.service';
import { StorageService } from '../storage/storage.service';
import { quarantineKey } from './media.constants';

export interface HousekeepingResult {
  expiredSessions: number;
  deletedBlobs: number;
  removedTempFiles: number;
  freedBytes: number;
}

/**
 * Storage housekeeping hook (Phase 2 → scheduled in Phase 8).
 *
 * Runs per institution inside an RLS-scoped transaction context. Phase 8's
 * scheduler iterates institutions and calls `cleanupInstitution` on a timer:
 *  - abandoned upload sessions past their 24 h TTL release their quota
 *    reservation and abort staged parts/multipart uploads
 *  - zero-reference blobs past the grace period are deleted from storage,
 *    their used bytes are released, and tombstoned material rows are cleared
 *  - stale temp files (local driver) older than the TTL are removed
 */
@Injectable()
export class StorageHousekeepingService {
  private readonly logger = new Logger(StorageHousekeepingService.name);
  private readonly sessionTtlHours: number;
  private readonly orphanGraceHours: number;

  constructor(
    private readonly db: DatabaseService,
    private readonly storage: StorageService,
    private readonly audit: AuditService,
    config: ConfigService<Env, true>,
  ) {
    this.sessionTtlHours = config.get('UPLOAD_SESSION_TTL_HOURS', { infer: true });
    this.orphanGraceHours = config.get('BLOB_ORPHAN_GRACE_HOURS', { infer: true });
  }

  async cleanupInstitution(institutionId: string, now: Date = new Date()): Promise<HousekeepingResult> {
    const result: HousekeepingResult = {
      expiredSessions: 0,
      deletedBlobs: 0,
      removedTempFiles: 0,
      freedBytes: 0,
    };

    // 1. Expire abandoned open upload sessions.
    const expired = await this.db.withContext(institutionId, undefined, (tx) =>
      tx
        .select()
        .from(uploadSessions)
        .where(
          and(
            eq(uploadSessions.institutionId, institutionId),
            eq(uploadSessions.status, 'open'),
            lte(uploadSessions.expiresAt, now),
          ),
        ),
    );
    for (const session of expired) {
      try {
        if (session.driverUploadId) {
          await this.storage.driver.abortChunkedUpload(
            quarantineKey(institutionId, session.id),
            session.driverUploadId,
          );
        }
      } catch (error) {
        this.logger.warn(
          `Could not abort storage for expired upload session ${session.id}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      const applied = await this.db.withContext(institutionId, undefined, async (tx) => {
        await tx.execute(sql`select id from upload_sessions where id = ${session.id} for update`);
        const [current] = await tx
          .select({ status: uploadSessions.status })
          .from(uploadSessions)
          .where(eq(uploadSessions.id, session.id))
          .limit(1);
        if (!current || current.status !== 'open') return false;
        await tx
          .update(uploadSessions)
          .set({ status: 'expired', updatedAt: new Date() })
          .where(eq(uploadSessions.id, session.id));
        await tx.execute(sql`
          update institutions
          set storage_reserved_bytes = greatest(storage_reserved_bytes - ${session.sizeBytes}, 0),
              updated_at = now()
          where id = ${institutionId}
        `);
        await this.audit.record(
          {
            institutionId,
            actorUserId: session.createdByUserId,
            action: 'media.upload_session_expired',
            entityType: 'upload_session',
            entityId: session.id,
            metadata: { sizeBytes: session.sizeBytes },
          },
          tx,
        );
        return true;
      });
      if (applied) result.expiredSessions += 1;
    }

    // 2. Garbage-collect zero-reference blobs after the grace period.
    const cutoff = new Date(now.getTime() - this.orphanGraceHours * 3_600_000);
    const orphaned = await this.db.withContext(institutionId, undefined, (tx) =>
      tx
        .select()
        .from(storageBlobs)
        .where(
          and(
            eq(storageBlobs.institutionId, institutionId),
            eq(storageBlobs.refCount, 0),
            isNotNull(storageBlobs.orphanedAt),
            lte(storageBlobs.orphanedAt, cutoff),
          ),
        ),
    );
    for (const blob of orphaned) {
      await this.storage.driver.delete(blob.storageKey).catch((error: unknown) => {
        this.logger.warn(
          `Could not delete orphaned blob object ${blob.storageKey}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      });
      const freed = await this.db.withContext(institutionId, undefined, async (tx) => {
        await tx.execute(sql`select id from storage_blobs where id = ${blob.id} for update`);
        const [current] = await tx
          .select()
          .from(storageBlobs)
          .where(eq(storageBlobs.id, blob.id))
          .limit(1);
        if (!current || current.refCount !== 0 || !current.orphanedAt || current.orphanedAt > cutoff) {
          return 0;
        }
        // Soft-deleted material tombstones keep a restrict FK, so remove them
        // before deleting the blob row (active materials have ref_count > 0).
        await tx
          .delete(lessonMaterials)
          .where(
            and(
              eq(lessonMaterials.blobId, blob.id),
              eq(lessonMaterials.status, 'deleted'),
            ),
          );
        await tx
          .update(uploads)
          .set({ blobId: null })
          .where(eq(uploads.blobId, blob.id));
        await tx.delete(storageBlobs).where(eq(storageBlobs.id, blob.id));
        await tx.execute(sql`
          update institutions
          set storage_used_bytes = greatest(storage_used_bytes - ${current.sizeBytes}, 0),
              updated_at = now()
          where id = ${institutionId}
        `);
        await this.audit.record(
          {
            institutionId,
            actorUserId: null,
            action: 'media.blob_garbage_collected',
            entityType: 'storage_blob',
            entityId: blob.id,
            metadata: { sha256: current.sha256, sizeBytes: current.sizeBytes },
          },
          tx,
        );
        return current.sizeBytes;
      });
      if (freed > 0) {
        result.deletedBlobs += 1;
        result.freedBytes += freed;
      }
    }

    // 3. Remove stale temp files / staging dirs (local driver).
    if (this.storage.driver.cleanupTemp) {
      result.removedTempFiles = await this.storage.driver
        .cleanupTemp(this.sessionTtlHours * 3_600_000)
        .catch(() => 0);
    }
    return result;
  }
}

import { createHash, randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import { Transform } from 'node:stream';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GoneException,
  HttpException,
  Injectable,
  NotFoundException,
  PayloadTooLargeException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { DatabaseTransaction } from '@learnloop/db';
import {
  institutions,
  lessonMaterials,
  sections,
  storageBlobs,
  uploadSessions,
  uploads,
  visibleSectionsWhere,
} from '@learnloop/db';
import type { AccessSubject } from '@learnloop/shared';
import { and, desc, eq, sql } from 'drizzle-orm';
import { AuditService } from '../audit/audit.service';
import type { Env } from '../config/env';
import { DatabaseService } from '../database/database.service';
import { PolicyService } from '../permissions/policy.service';
import type { PolicySubject } from '../permissions/policy.types';
import {
  detectAllowedFileType,
  fileExtension,
  MAGIC_RULES,
  maxUploadBytesFor,
  UnsupportedUploadTypeError,
  validateUploadSize,
  UPLOAD_CONTEXT_POLICIES,
} from '../storage/magic-bytes';
import { StorageService } from '../storage/storage.service';
import {
  contentDisposition,
  etagMatches,
  formatEtag,
  parseRangeHeader,
} from '../storage/filenames';
import {
  blobStorageKey,
  quarantineKey,
  type MediaScanJobData,
} from './media.constants';
import type { CreateMaterialInput, StartUploadInput } from './media.schemas';
import { MediaQueueService } from './media.queue';
import { MediaLifecycleRegistry } from './media-lifecycle';
import { MediaScanService } from './media-scan.service';

function toPublicSession(session: typeof uploadSessions.$inferSelect) {
  return {
    id: session.id,
    context: session.context,
    sectionId: session.sectionId,
    filename: session.originalFilename,
    mimeType: session.mimeType,
    sizeBytes: session.sizeBytes,
    expectedSha256: session.expectedSha256,
    chunkSizeBytes: session.chunkSizeBytes,
    totalChunks: session.totalChunks,
    uploadedChunks: [...session.receivedChunks].sort((a, b) => a - b),
    receivedChunks: [...session.receivedChunks].sort((a, b) => a - b),
    status: session.status,
    expiresAt: session.expiresAt,
    completedAt: session.completedAt,
    createdAt: session.createdAt,
  };
}

/** Public upload view: never expose internal storage keys to API clients. */
function toPublicUpload(upload: typeof uploads.$inferSelect) {
  return {
    id: upload.id,
    uploadSessionId: upload.uploadSessionId,
    sectionId: upload.sectionId,
    context: upload.context,
    originalFilename: upload.originalFilename,
    mimeType: upload.mimeType,
    sizeBytes: upload.sizeBytes,
    sha256: upload.sha256,
    status: upload.status,
    blobId: upload.blobId,
    scanNote: upload.scanNote,
    scannedAt: upload.scannedAt,
    createdAt: upload.createdAt,
    updatedAt: upload.updatedAt,
  };
}

function actorPermissionFor(context: 'lesson' | 'submission' | 'avatar'): 'content:upload' | 'submission:create' {
  return context === 'submission' ? 'submission:create' : 'content:upload';
}

async function readStreamPrefix(stream: Readable, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const raw of stream) {
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as Uint8Array);
    const take = chunk.subarray(0, maxBytes - total);
    chunks.push(take);
    total += take.length;
    if (total >= maxBytes) break;
  }
  stream.destroy();
  return Buffer.concat(chunks).slice(0, maxBytes);
}

async function sha256Stream(stream: Readable): Promise<string> {
  const hash = createHash('sha256');
  for await (const raw of stream) {
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as Uint8Array);
    hash.update(chunk);
  }
  return hash.digest('hex');
}

@Injectable()
export class MediaService {
  private readonly chunkSizeBytes: number;
  private readonly sessionTtlHours: number;
  private readonly scanMode: 'inline' | 'async';

  constructor(
    private readonly db: DatabaseService,
    private readonly storage: StorageService,
    private readonly scanner: MediaScanService,
    private readonly queue: MediaQueueService,
    private readonly lifecycle: MediaLifecycleRegistry,
    private readonly policy: PolicyService,
    private readonly audit: AuditService,
    config: ConfigService<Env, true>,
  ) {
    this.chunkSizeBytes = config.get('UPLOAD_CHUNK_SIZE_BYTES', { infer: true });
    this.sessionTtlHours = config.get('UPLOAD_SESSION_TTL_HOURS', { infer: true });
    this.scanMode = config.get('MEDIA_SCAN_MODE', { infer: true });
  }

  // --- Upload sessions -------------------------------------------------------

  async startUpload(
    institutionId: string,
    userId: string,
    subject: PolicySubject,
    input: StartUploadInput,
  ) {
    const policy = UPLOAD_CONTEXT_POLICIES[input.context];
    const sizeCheck = validateUploadSize(input.context, input.sizeBytes);
    if (!sizeCheck.ok) {
      if (input.sizeBytes > maxUploadBytesFor(input.context)) {
        throw new PayloadTooLargeException({
          title: 'Payload Too Large',
          detail: sizeCheck.message,
          code: 'file_too_large',
        });
      }
      throw new BadRequestException(sizeCheck.message);
    }
    const extension = fileExtension(input.filename);
    if (!extension || !policy.allowedExtensions.includes(extension)) {
      throw new UnsupportedMediaTypeException({
        title: 'Unsupported Media Type',
        detail: `Unsupported file type for ${input.context}. Allowed: ${policy.description}.`,
        code: 'unsupported_file_type',
      });
    }
    const requiredPermission = actorPermissionFor(input.context);
    if (subject.scopes[requiredPermission] === undefined) {
      throw new ForbiddenException({
        title: 'Forbidden',
        detail: `You do not have permission to start ${input.context} uploads (${requiredPermission}).`,
        code: 'permission_denied',
      });
    }
    if ((input.context === 'lesson' || input.context === 'submission') && !input.sectionId) {
      throw new BadRequestException(`sectionId is required for ${input.context} uploads`);
    }
    if (input.sectionId) {
      const section = await this.db.withContext(institutionId, userId, async (tx) => {
        const [row] = await tx
          .select({ id: sections.id, branchId: sections.branchId })
          .from(sections)
          .where(eq(sections.id, input.sectionId as string))
          .limit(1);
        return row;
      });
      if (!section) throw new NotFoundException('Section not found');
      const allowed = await this.policy.can(subject, requiredPermission, {
        type: 'section',
        sectionId: section.id,
        branchId: section.branchId,
      });
      if (!allowed) {
        throw new ForbiddenException({
          title: 'Forbidden',
          detail: `You cannot upload ${input.context} files to this section.`,
          code: 'permission_denied',
        });
      }
    } else if (input.context === 'submission') {
      throw new BadRequestException('sectionId is required for submission uploads');
    }

    const sessionId = randomUUID();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + this.sessionTtlHours * 3_600_000);
    const totalChunks = Math.ceil(input.sizeBytes / this.chunkSizeBytes);
    const expectedSha256 = input.expectedSha256?.toLowerCase() ?? null;
    const originalFilename = input.filename;

    const session = await this.db.withContext(institutionId, userId, async (tx) => {
      const reserved = await tx.execute(sql`
        update institutions
        set storage_reserved_bytes = storage_reserved_bytes + ${input.sizeBytes},
            updated_at = now()
        where id = ${institutionId}
          and storage_used_bytes + storage_reserved_bytes + ${input.sizeBytes}
              <= storage_quota_bytes::bigint
        returning storage_quota_bytes::bigint as quota_bytes,
                  storage_used_bytes, storage_reserved_bytes
      `);
      if (reserved.rows.length === 0) {
        const exists = await tx
          .select({ id: institutions.id })
          .from(institutions)
          .where(eq(institutions.id, institutionId))
          .limit(1);
        if (!exists[0]) throw new NotFoundException('Institution not found');
        throw new PayloadTooLargeException({
          title: 'Payload Too Large',
          detail: 'Institution storage quota is exhausted.',
          code: 'storage_quota_exceeded',
        });
      }
      const [row] = await tx
        .insert(uploadSessions)
        .values({
          id: sessionId,
          institutionId,
          sectionId: input.sectionId ?? null,
          createdByUserId: userId,
          context: input.context,
          originalFilename,
          mimeType: input.mimeType ?? null,
          sizeBytes: input.sizeBytes,
          expectedSha256,
          chunkSizeBytes: this.chunkSizeBytes,
          totalChunks,
          receivedChunks: [],
          chunkEtags: {},
          status: 'open',
          expiresAt,
        })
        .returning();
      await this.audit.record(
        {
          institutionId,
          actorUserId: userId,
          action: 'media.upload_session_started',
          entityType: 'upload_session',
          entityId: sessionId,
          metadata: { context: input.context, sizeBytes: input.sizeBytes, sectionId: input.sectionId ?? null },
        },
        tx,
      );
      return row;
    });

    // Begin the driver-side chunked upload after the reservation is committed.
    try {
      const handle = await this.storage.driver.beginChunkedUpload(
        quarantineKey(institutionId, session.id),
        {
          contentType: input.mimeType ?? MAGIC_RULES[extension]?.mimeType,
          contentLength: input.sizeBytes,
        },
      );
      const [updated] = await this.db.withContext(institutionId, userId, (tx) =>
        tx
          .update(uploadSessions)
          .set({ driverUploadId: handle.uploadId, updatedAt: new Date() })
          .where(eq(uploadSessions.id, session.id))
          .returning(),
      );
      return { session: toPublicSession(updated), chunkSizeBytes: this.chunkSizeBytes };
    } catch (error) {
      await this.releaseFailedSession(institutionId, session.id, session.sizeBytes);
      throw error;
    }
  }

  async getUploadStatus(
    institutionId: string,
    userId: string,
    subject: PolicySubject,
    sessionId: string,
  ) {
    return this.db.withContext(institutionId, userId, async (tx) => {
      const [session] = await tx
        .select()
        .from(uploadSessions)
        .where(eq(uploadSessions.id, sessionId))
        .limit(1);
      if (!session) throw new NotFoundException('Upload session not found');
      if (
        session.createdByUserId !== userId &&
        subject.scopes[actorPermissionFor(session.context)] !== 'all'
      ) {
        throw new NotFoundException('Upload session not found');
      }
      const [upload] = await tx
        .select()
        .from(uploads)
        .where(eq(uploads.uploadSessionId, sessionId))
        .limit(1);
      return { session: toPublicSession(session), upload: upload ? toPublicUpload(upload) : null };
    });
  }

  async uploadChunk(
    institutionId: string,
    userId: string,
    subject: PolicySubject,
    sessionId: string,
    chunkIndex: number,
    requestStream: Readable,
  ) {
    if (!Number.isInteger(chunkIndex) || chunkIndex < 0) {
      throw new BadRequestException('Chunk index must be a non-negative integer');
    }
    const session = await this.loadOwnedSession(institutionId, userId, subject, sessionId);
    if (session.status !== 'open') {
      throw new ConflictException({
        title: 'Conflict',
        detail: `Upload session is ${session.status}.`,
        code: 'upload_session_not_open',
      });
    }
    if (session.expiresAt.getTime() <= Date.now()) {
      throw new GoneException({
        title: 'Gone',
        detail: 'Upload session has expired.',
        code: 'upload_session_expired',
      });
    }
    if (chunkIndex >= session.totalChunks) {
      throw new BadRequestException({
        title: 'Invalid chunk index',
        detail: `Chunk index must be between 0 and ${session.totalChunks - 1}.`,
        code: 'invalid_chunk_index',
      });
    }
    const expectedBytes = this.expectedChunkSize(session, chunkIndex);

    let driverUploadId = session.driverUploadId;
    const key = quarantineKey(institutionId, session.id);
    if (!driverUploadId) {
      const handle = await this.storage.driver.beginChunkedUpload(key, {
        contentType: session.mimeType ?? undefined,
        contentLength: session.sizeBytes,
      });
      driverUploadId = handle.uploadId;
      await this.db.withContext(institutionId, userId, (tx) =>
        tx
          .update(uploadSessions)
          .set({ driverUploadId, updatedAt: new Date() })
          .where(eq(uploadSessions.id, session.id)),
      );
    }

    const limiter = this.createChunkLimiter(requestStream, expectedBytes);
    const uploaded = await this.storage.driver.uploadChunk(
      key,
      driverUploadId,
      chunkIndex + 1,
      limiter,
      expectedBytes,
    );

    return this.db.withContext(institutionId, userId, async (tx) => {
      await tx.execute(sql`select id from upload_sessions where id = ${sessionId} for update`);
      const [current] = await tx
        .select()
        .from(uploadSessions)
        .where(eq(uploadSessions.id, sessionId))
        .limit(1);
      if (!current) throw new NotFoundException('Upload session not found');
      if (current.status !== 'open') {
        throw new ConflictException({
          title: 'Conflict',
          detail: `Upload session is ${current.status}.`,
          code: 'upload_session_not_open',
        });
      }
      const received = new Set(current.receivedChunks);
      received.add(chunkIndex);
      const sorted = [...received].sort((a, b) => a - b);
      const chunkEtags = {
        ...current.chunkEtags,
        [String(chunkIndex)]: uploaded.etag,
      };
      const [updated] = await tx
        .update(uploadSessions)
        .set({
          receivedChunks: sorted,
          chunkEtags,
          updatedAt: new Date(),
        })
        .where(eq(uploadSessions.id, sessionId))
        .returning();
      return {
        uploadSessionId: sessionId,
        chunkIndex,
        chunkSizeBytes: expectedBytes,
        uploadedChunks: sorted,
        receivedChunks: sorted,
        totalChunks: updated.totalChunks,
        complete: sorted.length === updated.totalChunks,
      };
    });
  }

  async completeUpload(
    institutionId: string,
    userId: string,
    subject: PolicySubject,
    sessionId: string,
  ) {
    const session = await this.loadOwnedSession(institutionId, userId, subject, sessionId);
    if (session.status === 'completed') {
      const existing = await this.db.withContext(institutionId, userId, (tx) =>
        tx.select().from(uploads).where(eq(uploads.uploadSessionId, sessionId)).limit(1),
      );
      if (existing[0]) return { upload: toPublicUpload(existing[0]), alreadyCompleted: true };
    }
    if (session.status !== 'open') {
      throw new ConflictException({
        title: 'Conflict',
        detail: `Upload session is ${session.status}.`,
        code: 'upload_session_not_open',
      });
    }
    if (session.expiresAt.getTime() <= Date.now()) {
      throw new GoneException({
        title: 'Gone',
        detail: 'Upload session has expired.',
        code: 'upload_session_expired',
      });
    }
    const received = new Set(session.receivedChunks);
    const missing: number[] = [];
    for (let index = 0; index < session.totalChunks; index += 1) {
      if (!received.has(index)) missing.push(index);
    }
    if (missing.length > 0) {
      throw new BadRequestException({
        title: 'Incomplete upload',
        detail: `${missing.length} chunk(s) are still missing (first missing index: ${missing[0]}).`,
        code: 'incomplete_upload',
        missingChunks: missing.slice(0, 20),
      });
    }
    const driverUploadId = session.driverUploadId;
    if (!driverUploadId) {
      throw new ConflictException({
        title: 'Conflict',
        detail: 'Upload session has no storage upload; start a new session.',
        code: 'upload_session_invalid',
      });
    }
    const key = quarantineKey(institutionId, session.id);
    const parts = [...received]
      .sort((a, b) => a - b)
      .map((index) => ({
        partNumber: index + 1,
        etag: session.chunkEtags[String(index)] ?? '',
      }));
    const completed = await this.storage.driver.completeChunkedUpload(key, driverUploadId, parts);
    if (completed.sizeBytes !== session.sizeBytes) {
      await this.rejectSession(
        institutionId,
        userId,
        session.id,
        session.sizeBytes,
        key,
        `size_mismatch: expected ${session.sizeBytes}, got ${completed.sizeBytes}`,
      );
      throw new BadRequestException({
        title: 'Invalid upload size',
        detail: `Uploaded size ${completed.sizeBytes} does not match declared ${session.sizeBytes}.`,
        code: 'size_mismatch',
      });
    }

    // Validate magic bytes from the persisted object (never trust client MIME).
    const headStream = await this.storage.driver.getStream(key, {
      start: 0,
      end: Math.min(15, session.sizeBytes - 1),
    });
    const head = await readStreamPrefix(headStream, 16);
    let detected: ReturnType<typeof detectAllowedFileType>;
    try {
      detected = detectAllowedFileType(session.context, session.originalFilename, head);
    } catch (error) {
      await this.rejectSession(
        institutionId,
        userId,
        session.id,
        session.sizeBytes,
        key,
        error instanceof Error ? error.message : 'unsupported_file_type',
      );
      throw new UnsupportedMediaTypeException({
        title: 'Unsupported Media Type',
        detail:
          error instanceof UnsupportedUploadTypeError
            ? error.message
            : 'File type is not allowed for this upload context.',
        code: 'unsupported_file_type',
      });
    }

    let sha256 = completed.sha256;
    if (!sha256) {
      sha256 = await sha256Stream(await this.storage.driver.getStream(key));
    }
    if (session.expectedSha256 && session.expectedSha256.toLowerCase() !== sha256) {
      await this.rejectSession(
        institutionId,
        userId,
        session.id,
        session.sizeBytes,
        key,
        `checksum_mismatch: expected ${session.expectedSha256}, got ${sha256}`,
      );
      throw new BadRequestException({
        title: 'Checksum mismatch',
        detail: 'The uploaded file SHA-256 does not match expectedSha256.',
        code: 'checksum_mismatch',
      });
    }

    const upload = await this.db.withContext(institutionId, userId, async (tx) => {
      await tx.execute(sql`select id from upload_sessions where id = ${sessionId} for update`);
      const [current] = await tx
        .select()
        .from(uploadSessions)
        .where(eq(uploadSessions.id, sessionId))
        .limit(1);
      if (!current) throw new NotFoundException('Upload session not found');
      if (current.status === 'completed') {
        const [existing] = await tx
          .select()
          .from(uploads)
          .where(eq(uploads.uploadSessionId, sessionId))
          .limit(1);
        if (existing) return existing;
      }
      if (current.status !== 'open') {
        throw new ConflictException({
          title: 'Conflict',
          detail: `Upload session is ${current.status}.`,
          code: 'upload_session_not_open',
        });
      }
      const [inserted] = await tx
        .insert(uploads)
        .values({
          institutionId,
          uploadSessionId: sessionId,
          sectionId: current.sectionId,
          createdByUserId: userId,
          context: current.context,
          originalFilename: current.originalFilename,
          mimeType: detected.mimeType,
          sizeBytes: current.sizeBytes,
          sha256,
          status: 'quarantined',
          storageKey: key,
        })
        .returning();
      await tx
        .update(uploadSessions)
        .set({ status: 'completed', completedAt: new Date(), updatedAt: new Date() })
        .where(eq(uploadSessions.id, sessionId));
      await this.audit.record(
        {
          institutionId,
          actorUserId: userId,
          action: 'media.upload_quarantined',
          entityType: 'upload',
          entityId: inserted.id,
          metadata: { sha256, sizeBytes: inserted.sizeBytes, context: inserted.context },
        },
        tx,
      );
      return inserted;
    });

    await this.lifecycle.notify({
      phase: 'quarantined',
      institutionId,
      uploadSessionId: upload.uploadSessionId,
      uploadId: upload.id,
      upload,
    });

    let finalUpload = upload;
    if (this.scanMode === 'inline') {
      finalUpload = await this.scanner.scanUpload(institutionId, upload.id);
    } else {
      await this.queue.enqueueScan({ institutionId, uploadId: upload.id } satisfies MediaScanJobData);
    }
    return { upload: toPublicUpload(finalUpload), alreadyCompleted: false };
  }

  async abortUpload(
    institutionId: string,
    userId: string,
    subject: PolicySubject,
    sessionId: string,
  ): Promise<void> {
    const session = await this.loadOwnedSession(institutionId, userId, subject, sessionId);
    if (session.status === 'aborted' || session.status === 'expired') return;
    if (session.status !== 'open') {
      throw new ConflictException({
        title: 'Conflict',
        detail: 'Completed upload sessions cannot be aborted.',
        code: 'upload_session_not_open',
      });
    }
    const key = quarantineKey(institutionId, sessionId);
    await this.db.withContext(institutionId, userId, async (tx) => {
      await tx.execute(sql`select id from upload_sessions where id = ${sessionId} for update`);
      const [current] = await tx
        .select()
        .from(uploadSessions)
        .where(eq(uploadSessions.id, sessionId))
        .limit(1);
      if (!current || current.status !== 'open') return;
      await tx
        .update(uploadSessions)
        .set({ status: 'aborted', updatedAt: new Date() })
        .where(eq(uploadSessions.id, sessionId));
      await tx.execute(sql`
        update institutions
        set storage_reserved_bytes = greatest(storage_reserved_bytes - ${current.sizeBytes}, 0),
            updated_at = now()
        where id = ${institutionId}
      `);
      await this.audit.record(
        {
          institutionId,
          actorUserId: userId,
          action: 'media.upload_session_aborted',
          entityType: 'upload_session',
          entityId: sessionId,
        },
        tx,
      );
    });
    if (session.driverUploadId) {
      await this.storage.driver
        .abortChunkedUpload(key, session.driverUploadId)
        .catch(() => undefined);
    }
    await this.storage.driver.delete(key).catch(() => undefined);
  }

  // --- Materials -------------------------------------------------------------

  async createMaterial(
    institutionId: string,
    userId: string,
    subject: PolicySubject,
    input: CreateMaterialInput,
  ) {
    const upload = await this.db.withContext(institutionId, userId, async (tx) => {
      const [row] = await tx.select().from(uploads).where(eq(uploads.id, input.uploadId)).limit(1);
      return row;
    });
    if (!upload) throw new NotFoundException('Upload not found');
    if (upload.context !== 'lesson') {
      throw new BadRequestException('Only lesson-context uploads can be published as materials');
    }
    if (upload.sectionId !== input.sectionId) {
      throw new BadRequestException('sectionId must match the upload session section');
    }
    if (upload.status !== 'clean' || !upload.blobId) {
      throw new ConflictException({
        title: 'Conflict',
        detail: `Upload is ${upload.status}; only clean uploads can be published as materials.`,
        code: 'upload_not_clean',
      });
    }
    const section = await this.db.withContext(institutionId, userId, async (tx) => {
      const [row] = await tx
        .select({ id: sections.id, branchId: sections.branchId })
        .from(sections)
        .where(eq(sections.id, input.sectionId))
        .limit(1);
      return row;
    });
    if (!section) throw new NotFoundException('Section not found');
    const allowed = await this.policy.can(subject, 'content:upload', {
      type: 'section',
      sectionId: section.id,
      branchId: section.branchId,
    });
    if (!allowed) {
      throw new ForbiddenException({
        title: 'Forbidden',
        detail: 'You cannot publish materials to this section.',
        code: 'permission_denied',
      });
    }

    return this.db.withContext(institutionId, userId, async (tx) => {
      await tx.execute(sql`select id from uploads where id = ${input.uploadId} for update`);
      const [currentUpload] = await tx
        .select()
        .from(uploads)
        .where(eq(uploads.id, input.uploadId))
        .limit(1);
      if (!currentUpload || currentUpload.status !== 'clean' || !currentUpload.blobId) {
        throw new ConflictException({
          title: 'Conflict',
          detail: 'Upload is no longer clean.',
          code: 'upload_not_clean',
        });
      }
      const [existing] = await tx
        .select({ id: lessonMaterials.id })
        .from(lessonMaterials)
        .where(eq(lessonMaterials.uploadId, input.uploadId))
        .limit(1);
      if (existing) {
        throw new ConflictException({
          title: 'Conflict',
          detail: 'This upload has already been published as a material.',
          code: 'material_exists',
        });
      }
      await tx.execute(sql`select id from storage_blobs where id = ${currentUpload.blobId} for update`);
      const [blob] = await tx
        .select()
        .from(storageBlobs)
        .where(eq(storageBlobs.id, currentUpload.blobId))
        .limit(1);
      if (!blob) throw new NotFoundException('Stored blob not found');
      await tx
        .update(storageBlobs)
        .set({
          refCount: blob.refCount + 1,
          orphanedAt: null,
          updatedAt: new Date(),
        })
        .where(eq(storageBlobs.id, blob.id));
      const [material] = await tx
        .insert(lessonMaterials)
        .values({
          institutionId,
          sectionId: input.sectionId,
          uploadId: currentUpload.id,
          blobId: blob.id,
          title: input.title,
          description: input.description ?? null,
          originalFilename: currentUpload.originalFilename,
          mimeType: currentUpload.mimeType,
          sizeBytes: currentUpload.sizeBytes,
          sha256: currentUpload.sha256,
          status: 'clean',
          uploadedByUserId: userId,
        })
        .returning();
      await this.audit.record(
        {
          institutionId,
          actorUserId: userId,
          action: 'material.create',
          entityType: 'lesson_material',
          entityId: material.id,
          metadata: {
            sectionId: input.sectionId,
            blobId: blob.id,
            sha256: currentUpload.sha256,
            sizeBytes: currentUpload.sizeBytes,
          },
        },
        tx,
      );
      return material;
    });
  }

  async listMaterials(
    institutionId: string,
    subject: AccessSubject,
    filters: { sectionId?: string; uploadedByMe?: boolean } = {},
  ) {
    return this.db.withContext(institutionId, subject.userId, async (tx) => {
      const conditions = [
        eq(lessonMaterials.status, 'clean'),
        visibleSectionsWhere(subject),
      ];
      if (filters.sectionId) conditions.push(eq(lessonMaterials.sectionId, filters.sectionId));
      if (filters.uploadedByMe) {
        conditions.push(eq(lessonMaterials.uploadedByUserId, subject.userId));
      }
      return tx
        .select({
          id: lessonMaterials.id,
          sectionId: lessonMaterials.sectionId,
          sectionName: sections.name,
          title: lessonMaterials.title,
          description: lessonMaterials.description,
          originalFilename: lessonMaterials.originalFilename,
          mimeType: lessonMaterials.mimeType,
          sizeBytes: lessonMaterials.sizeBytes,
          sha256: lessonMaterials.sha256,
          status: lessonMaterials.status,
          uploadedByUserId: lessonMaterials.uploadedByUserId,
          createdAt: lessonMaterials.createdAt,
          updatedAt: lessonMaterials.updatedAt,
        })
        .from(lessonMaterials)
        .innerJoin(sections, eq(sections.id, lessonMaterials.sectionId))
        .where(and(...conditions))
        .orderBy(desc(lessonMaterials.createdAt));
    });
  }

  async getMaterial(institutionId: string, subject: AccessSubject, materialId: string) {
    return this.db.withContext(institutionId, subject.userId, async (tx) => {
      const [row] = await tx
        .select({
          id: lessonMaterials.id,
          sectionId: lessonMaterials.sectionId,
          sectionName: sections.name,
          title: lessonMaterials.title,
          description: lessonMaterials.description,
          originalFilename: lessonMaterials.originalFilename,
          mimeType: lessonMaterials.mimeType,
          sizeBytes: lessonMaterials.sizeBytes,
          sha256: lessonMaterials.sha256,
          status: lessonMaterials.status,
          uploadedByUserId: lessonMaterials.uploadedByUserId,
          createdAt: lessonMaterials.createdAt,
          updatedAt: lessonMaterials.updatedAt,
        })
        .from(lessonMaterials)
        .innerJoin(sections, eq(sections.id, lessonMaterials.sectionId))
        .where(
          and(
            eq(lessonMaterials.id, materialId),
            eq(lessonMaterials.status, 'clean'),
            visibleSectionsWhere(subject),
          ),
        )
        .limit(1);
      if (!row) throw new NotFoundException('Material not found');
      return row;
    });
  }

  async prepareDownload(
    institutionId: string,
    subject: AccessSubject,
    materialId: string,
    rangeHeader: string | undefined,
    ifNoneMatch: string | undefined,
  ) {
    const row = await this.db.withContext(institutionId, subject.userId, async (tx) => {
      const [material] = await tx
        .select({
          id: lessonMaterials.id,
          originalFilename: lessonMaterials.originalFilename,
          mimeType: lessonMaterials.mimeType,
          sizeBytes: lessonMaterials.sizeBytes,
          sha256: lessonMaterials.sha256,
          storageKey: storageBlobs.storageKey,
        })
        .from(lessonMaterials)
        .innerJoin(sections, eq(sections.id, lessonMaterials.sectionId))
        .innerJoin(storageBlobs, eq(storageBlobs.id, lessonMaterials.blobId))
        .where(
          and(
            eq(lessonMaterials.id, materialId),
            eq(lessonMaterials.status, 'clean'),
            visibleSectionsWhere(subject),
          ),
        )
        .limit(1);
      return material;
    });
    if (!row) throw new NotFoundException('Material not found');
    const stat = await this.storage.driver.stat(row.storageKey);
    if (!stat) throw new NotFoundException('Stored material file not found');
    const sizeBytes = stat.sizeBytes || row.sizeBytes;
    const etag = formatEtag(row.sha256);
    if (etagMatches(ifNoneMatch, etag)) {
      return {
        notModified: true as const,
        etag,
        filename: row.originalFilename,
        mimeType: row.mimeType ?? 'application/octet-stream',
        sizeBytes,
      };
    }
    const parsed = parseRangeHeader(rangeHeader, sizeBytes);
    if (parsed.kind === 'unsatisfiable') {
      throw new RangeNotSatisfiableException(sizeBytes);
    }
    const range = parsed.kind === 'range' ? parsed : undefined;
    const stream = await this.storage.driver.getStream(
      row.storageKey,
      range ? { start: range.start, end: range.end } : undefined,
    );
    return {
      notModified: false as const,
      etag,
      filename: row.originalFilename,
      mimeType: row.mimeType ?? 'application/octet-stream',
      sizeBytes,
      range,
      stream,
    };
  }

  async deleteMaterial(
    institutionId: string,
    userId: string,
    subject: PolicySubject,
    materialId: string,
  ): Promise<void> {
    const material = await this.db.withContext(institutionId, userId, async (tx) => {
      const [row] = await tx
        .select({
          id: lessonMaterials.id,
          sectionId: lessonMaterials.sectionId,
          status: lessonMaterials.status,
          blobId: lessonMaterials.blobId,
        })
        .from(lessonMaterials)
        .where(eq(lessonMaterials.id, materialId))
        .limit(1);
      return row;
    });
    if (!material || material.status !== 'clean') {
      throw new NotFoundException('Material not found');
    }
    const section = await this.db.withContext(institutionId, userId, async (tx) => {
      const [row] = await tx
        .select({ id: sections.id, branchId: sections.branchId })
        .from(sections)
        .where(eq(sections.id, material.sectionId))
        .limit(1);
      return row;
    });
    if (!section) throw new NotFoundException('Section not found');
    const allowed = await this.policy.can(subject, 'content:upload', {
      type: 'section',
      sectionId: section.id,
      branchId: section.branchId,
    });
    if (!allowed) {
      throw new ForbiddenException({
        title: 'Forbidden',
        detail: 'You cannot delete materials in this section.',
        code: 'permission_denied',
      });
    }
    await this.db.withContext(institutionId, userId, async (tx) => {
      await tx.execute(sql`select id from lesson_materials where id = ${materialId} for update`);
      const [current] = await tx
        .select()
        .from(lessonMaterials)
        .where(eq(lessonMaterials.id, materialId))
        .limit(1);
      if (!current || current.status !== 'clean') {
        throw new NotFoundException('Material not found');
      }
      await tx.execute(sql`select id from storage_blobs where id = ${current.blobId} for update`);
      const [blob] = await tx
        .select()
        .from(storageBlobs)
        .where(eq(storageBlobs.id, current.blobId))
        .limit(1);
      if (!blob) throw new NotFoundException('Stored blob not found');
      const nextRefCount = Math.max(0, blob.refCount - 1);
      await tx
        .update(lessonMaterials)
        .set({ status: 'deleted', deletedAt: new Date(), updatedAt: new Date() })
        .where(eq(lessonMaterials.id, materialId));
      await tx
        .update(storageBlobs)
        .set({
          refCount: nextRefCount,
          orphanedAt: nextRefCount === 0 ? new Date() : blob.orphanedAt,
          updatedAt: new Date(),
        })
        .where(eq(storageBlobs.id, blob.id));
      await this.audit.record(
        {
          institutionId,
          actorUserId: userId,
          action: 'material.delete',
          entityType: 'lesson_material',
          entityId: materialId,
          metadata: { blobId: blob.id, refCount: nextRefCount },
        },
        tx,
      );
    });
  }

  // --- Quota summary ---------------------------------------------------------

  async quotaSummary(institutionId: string) {
    return this.db.withContext(institutionId, undefined, async (tx) => {
      const result = await tx.execute(sql`
        select storage_quota_bytes::bigint as quota_bytes,
               storage_used_bytes,
               storage_reserved_bytes
        from institutions
        where id = ${institutionId}
        limit 1
      `);
      const row = result.rows[0] as
        | { quota_bytes: string; storage_used_bytes: string; storage_reserved_bytes: string }
        | undefined;
      if (!row) throw new NotFoundException('Institution not found');
      const quotaBytes = Number(row.quota_bytes);
      const usedBytes = Number(row.storage_used_bytes);
      const reservedBytes = Number(row.storage_reserved_bytes);
      return {
        quotaBytes,
        usedBytes,
        reservedBytes,
        availableBytes: Math.max(0, quotaBytes - usedBytes - reservedBytes),
      };
    });
  }

  // --- Helpers ---------------------------------------------------------------

  private expectedChunkSize(session: typeof uploadSessions.$inferSelect, index: number): number {
    if (index < session.totalChunks - 1) return session.chunkSizeBytes;
    return session.sizeBytes - session.chunkSizeBytes * (session.totalChunks - 1);
  }

  private async loadOwnedSession(
    institutionId: string,
    userId: string,
    subject: PolicySubject,
    sessionId: string,
  ) {
    const session = await this.db.withContext(institutionId, userId, async (tx) => {
      const [row] = await tx
        .select()
        .from(uploadSessions)
        .where(eq(uploadSessions.id, sessionId))
        .limit(1);
      return row;
    });
    if (!session) throw new NotFoundException('Upload session not found');
    if (
      session.createdByUserId !== userId &&
      subject.scopes[actorPermissionFor(session.context)] !== 'all'
    ) {
      throw new NotFoundException('Upload session not found');
    }
    return session;
  }

  private createChunkLimiter(source: Readable, expectedBytes: number): Transform {
    let received = 0;
    const limiter = new Transform({
      transform(chunk: Buffer | string, _encoding, callback) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        received += buffer.length;
        if (received > expectedBytes) {
          callback(
            new PayloadTooLargeException({
              title: 'Payload Too Large',
              detail: `Chunk exceeds the expected ${expectedBytes} bytes.`,
              code: 'chunk_too_large',
            }),
          );
          return;
        }
        callback(null, buffer);
      },
      flush(callback) {
        if (received !== expectedBytes) {
          callback(
            new BadRequestException({
              title: 'Invalid chunk size',
              detail: `Expected ${expectedBytes} bytes but received ${received}.`,
              code: 'invalid_chunk_size',
            }),
          );
          return;
        }
        callback();
      },
    });
    // Keep a permanent error listener: the driver pipeline rejects with the
    // same error, and Node may emit a follow-up destroy error after the
    // pipeline has already removed its own listener.
    limiter.on('error', () => undefined);
    source.on('error', (error) => limiter.destroy(error));
    source.on('aborted', () => limiter.destroy(new Error('Request aborted')));
    source.pipe(limiter);
    return limiter;
  }

  private async rejectSession(
    institutionId: string,
    userId: string,
    sessionId: string,
    sizeBytes: number,
    key: string,
    note: string,
  ): Promise<void> {
    await this.storage.driver.delete(key).catch(() => undefined);
    await this.db.withContext(institutionId, userId, async (tx) => {
      await tx.execute(sql`select id from upload_sessions where id = ${sessionId} for update`);
      const [current] = await tx
        .select()
        .from(uploadSessions)
        .where(eq(uploadSessions.id, sessionId))
        .limit(1);
      if (!current || current.status !== 'open') return;
      await tx
        .update(uploadSessions)
        .set({ status: 'aborted', updatedAt: new Date() })
        .where(eq(uploadSessions.id, sessionId));
      await tx.execute(sql`
        update institutions
        set storage_reserved_bytes = greatest(storage_reserved_bytes - ${sizeBytes}, 0),
            updated_at = now()
        where id = ${institutionId}
      `);
      await this.audit.record(
        {
          institutionId,
          actorUserId: userId,
          action: 'media.upload_rejected',
          entityType: 'upload_session',
          entityId: sessionId,
          metadata: { note: note.slice(0, 240) },
        },
        tx,
      );
    });
    await this.lifecycle.notify({
      phase: 'rejected',
      institutionId,
      uploadSessionId: sessionId,
      note,
    });
  }

  private async releaseFailedSession(
    institutionId: string,
    sessionId: string,
    sizeBytes: number,
  ): Promise<void> {
    await this.db.withContext(institutionId, undefined, async (tx) => {
      await tx.execute(sql`select id from upload_sessions where id = ${sessionId} for update`);
      const [current] = await tx
        .select()
        .from(uploadSessions)
        .where(eq(uploadSessions.id, sessionId))
        .limit(1);
      if (!current || current.status !== 'open') return;
      await tx
        .update(uploadSessions)
        .set({ status: 'aborted', updatedAt: new Date() })
        .where(eq(uploadSessions.id, sessionId));
      await tx.execute(sql`
        update institutions
        set storage_reserved_bytes = greatest(storage_reserved_bytes - ${sizeBytes}, 0),
            updated_at = now()
        where id = ${institutionId}
      `);
    });
  }
}

export class RangeNotSatisfiableException extends HttpException {
  constructor(readonly sizeBytes: number) {
    super(
      {
        title: 'Range Not Satisfiable',
        detail: 'Requested byte range is not satisfiable.',
        code: 'range_not_satisfiable',
        contentRange: `bytes */${sizeBytes}`,
      },
      416,
    );
  }
}

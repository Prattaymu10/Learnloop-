import { createReadStream } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  courses,
  lessons,
  mediaAssets,
  mediaRenditions,
  sections,
  transcripts,
  transcodeChunks,
  visibleSectionsWhere,
  type LessonStatus,
  type RenditionName,
} from '@learnloop/db';
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { AccessSubject } from '@learnloop/shared';
import { AuditService } from '../audit/audit.service';
import { CryptoService } from '../auth/crypto.service';
import type { Env } from '../config/env';
import { DatabaseService } from '../database/database.service';
import { MediaService } from '../media/media.service';
import { PolicyService } from '../permissions/policy.service';
import type { PolicySubject } from '../permissions/policy.types';
import { StorageService } from '../storage/storage.service';
import { fileExtension } from '../storage/magic-bytes';
import {
  ALL_RENDITIONS,
  VIDEO_EXTENSIONS,
  captionsKey,
  isRenditionName,
  lessonMasterKey,
  posterKey,
  renditionPlaylistKey,
  renditionSegmentKey,
  spriteKey,
} from './video.constants';
import { VideoPipelineService } from './video.pipeline.service';
import { VideoProgressService } from './video.progress.service';
import {
  rewriteMasterPlaylist,
  rewriteRenditionPlaylist,
  signedQuery,
  signPlaybackToken,
  verifyPlaybackToken,
  verifyUrlSignature,
  type SignedUrlKind,
} from './video.signing';
import type { CreateLessonInput } from './video.schemas';

function toPublicLesson(row: typeof lessons.$inferSelect, extra: Record<string, unknown> = {}) {
  return {
    id: row.id,
    sectionId: row.sectionId,
    title: row.title,
    description: row.description,
    status: row.status,
    processingStage: row.processingStage,
    processingPercent: row.processingPercent,
    errorCode: row.errorCode,
    errorMessage: row.errorMessage,
    durationSeconds: row.durationSeconds,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    playableAt: row.playableAt,
    readyAt: row.readyAt,
    failedAt: row.failedAt,
    ...extra,
  };
}

async function readStreamText(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const raw of stream) {
    chunks.push(Buffer.isBuffer(raw) ? raw : Buffer.from(raw as unknown as Uint8Array));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function isUuid(value: string | undefined): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

const PLAYBACK_STATUSES: LessonStatus[] = ['playable', 'ready'];

/**
 * Lesson creation, progress polling, protected HLS playback and admin
 * processing-issues actions (Phase 3, Module 2/3).
 *
 * Upload sessions reuse Phase 2's resumable chunked upload API. Creating a video
 * lesson opens a lesson-context upload session and stores an `uploading`
 * lesson row bound to it; the quarantine scan lifecycle (via
 * MediaLifecycleRegistry) then drives the lesson through
 * quarantined -> processing -> playable -> ready.
 */
@Injectable()
export class VideoService {
  private readonly signingSecret: string;
  private readonly playbackTokenTtl: number;
  private readonly playlistUrlTtl: number;
  private readonly segmentUrlTtl: number;
  private readonly assetUrlTtl: number;

  constructor(
    private readonly db: DatabaseService,
    private readonly storage: StorageService,
    private readonly media: MediaService,
    private readonly pipeline: VideoPipelineService,
    private readonly progress: VideoProgressService,
    private readonly policy: PolicyService,
    private readonly audit: AuditService,
    private readonly crypto: CryptoService,
    config: ConfigService<Env, true>,
  ) {
    this.signingSecret = config.get('HLS_SIGNING_SECRET', { infer: true });
    this.playbackTokenTtl = config.get('HLS_PLAYBACK_TOKEN_TTL_SECONDS', { infer: true });
    this.playlistUrlTtl = config.get('HLS_PLAYLIST_URL_TTL_SECONDS', { infer: true });
    this.segmentUrlTtl = config.get('HLS_SEGMENT_URL_TTL_SECONDS', { infer: true });
    this.assetUrlTtl = Math.max(60, this.segmentUrlTtl);
  }

  // --- Teacher lesson creation & listing -------------------------------------

  async createLesson(
    institutionId: string,
    userId: string,
    subject: PolicySubject,
    input: CreateLessonInput,
  ) {
    const extension = fileExtension(input.filename);
    if (!extension || !(VIDEO_EXTENSIONS as readonly string[]).includes(extension)) {
      throw new UnsupportedMediaTypeException({
        title: 'Unsupported Media Type',
        detail: `Video lessons accept ${VIDEO_EXTENSIONS.join(', ')} files.`,
        code: 'unsupported_file_type',
      });
    }
    const started = await this.media.startUpload(institutionId, userId, subject, {
      context: 'lesson',
      sectionId: input.sectionId,
      filename: input.filename,
      sizeBytes: input.sizeBytes,
      ...(input.mimeType ? { mimeType: input.mimeType } : {}),
      ...(input.expectedSha256 ? { expectedSha256: input.expectedSha256 } : {}),
    });
    const sessionId = started.session.id;
    try {
      const lesson = await this.db.withContext(institutionId, userId, async (tx) => {
        const [asset] = await tx
          .insert(mediaAssets)
          .values({
            institutionId,
            sizeBytes: input.sizeBytes,
            originalFilename: input.filename,
            mimeType: input.mimeType ?? null,
            status: 'pending',
          })
          .returning();
        const [row] = await tx
          .insert(lessons)
          .values({
            institutionId,
            sectionId: input.sectionId,
            assetId: asset.id,
            uploadSessionId: sessionId,
            createdByUserId: userId,
            title: input.title,
            description: input.description ?? null,
            status: 'uploading',
            processingStage: 'uploading',
            processingPercent: 0,
          })
          .returning();
        await this.audit.record(
          {
            institutionId,
            actorUserId: userId,
            action: 'video.lesson_created',
            entityType: 'lesson',
            entityId: row.id,
            metadata: {
              sectionId: input.sectionId,
              assetId: asset.id,
              uploadSessionId: sessionId,
              filename: input.filename,
              sizeBytes: input.sizeBytes,
            },
          },
          tx,
        );
        return row;
      });
      return {
        lesson: toPublicLesson(lesson),
        uploadSession: started.session,
        chunkSizeBytes: started.chunkSizeBytes,
      };
    } catch (error) {
      await this.media.abortUpload(institutionId, userId, subject, sessionId).catch(() => undefined);
      throw error;
    }
  }

  async listLessons(
    institutionId: string,
    subject: AccessSubject,
    filters: { sectionId?: string } = {},
  ) {
    const isStaff = Boolean(subject.scopes['content:upload']);
    const conditions = [
      eq(lessons.institutionId, institutionId),
      isNull(lessons.deletedAt),
      isNull(lessons.discardedAt),
      visibleSectionsWhere(subject),
    ];
    if (filters.sectionId) conditions.push(eq(lessons.sectionId, filters.sectionId));
    if (!isStaff) conditions.push(inArray(lessons.status, PLAYBACK_STATUSES));
    const rows = await this.db.withContext(institutionId, subject.userId, (tx) =>
      tx
        .select({
          lesson: lessons,
          sectionName: sections.name,
          courseTitle: courses.title,
        })
        .from(lessons)
        .innerJoin(sections, eq(sections.id, lessons.sectionId))
        .innerJoin(courses, eq(courses.id, sections.courseId))
        .where(and(...conditions))
        .orderBy(desc(lessons.createdAt))
        .limit(200),
    );
    return rows.map((row) =>
      toPublicLesson(row.lesson, {
        sectionName: row.sectionName,
        courseTitle: row.courseTitle,
        thumbnailUrl: row.lesson.thumbnailKey
          ? this.artifactPath(
              institutionId,
              row.lesson.id,
              'poster',
              'poster.jpg',
              this.assetUrlTtl,
            )
          : null,
      }),
    );
  }

  async getLesson(institutionId: string, subject: PolicySubject, lessonId: string) {
    const row = await this.loadVisibleLesson(institutionId, subject, lessonId, true);
    return {
      lesson: toPublicLesson(row.lesson, {
        sectionId: row.sectionId,
        sectionName: row.sectionName,
        branchId: row.sectionBranchId,
        courseTitle: row.courseTitle,
        thumbnailUrl: row.lesson.thumbnailKey
          ? this.artifactPath(institutionId, row.lesson.id, 'poster', 'poster.jpg', this.assetUrlTtl)
          : null,
        isCreator: row.lesson.createdByUserId === subject.userId,
      }),
    };
  }

  async getProgress(institutionId: string, subject: PolicySubject, lessonId: string) {
    const row = await this.loadVisibleLesson(institutionId, subject, lessonId, true);
    const lesson = row.lesson;
    const [latest, events, renditions, chunkCounts, transcriptRows] = await Promise.all([
      this.progress.getLatest(lessonId),
      this.progress.getEvents(lessonId, 50),
      this.db.withContext(institutionId, subject.userId, (tx) =>
        tx
          .select({
            name: mediaRenditions.name,
            status: mediaRenditions.status,
            width: mediaRenditions.width,
            height: mediaRenditions.height,
            errorMessage: mediaRenditions.errorMessage,
          })
          .from(mediaRenditions)
          .where(eq(mediaRenditions.lessonId, lessonId)),
      ),
      this.db.withContext(institutionId, subject.userId, (tx) =>
        tx
          .select({
            status: transcodeChunks.status,
            count: sql<number>`count(*)::int`,
          })
          .from(transcodeChunks)
          .where(eq(transcodeChunks.lessonId, lessonId))
          .groupBy(transcodeChunks.status),
      ),
      this.db.withContext(institutionId, subject.userId, (tx) =>
        tx
          .select({
            language: transcripts.language,
            status: transcripts.status,
            provider: transcripts.provider,
            errorMessage: transcripts.errorMessage,
          })
          .from(transcripts)
          .where(eq(transcripts.lessonId, lessonId))
          .limit(5),
      ),
    ]);
    const chunkSummary: Record<string, number> = { pending: 0, processing: 0, ready: 0, failed: 0 };
    for (const entry of chunkCounts) chunkSummary[entry.status] = entry.count;
    return {
      lessonId,
      status: lesson.status,
      stage: lesson.processingStage,
      percent: lesson.processingPercent,
      errorCode: lesson.errorCode,
      errorMessage: lesson.errorMessage,
      durationSeconds: lesson.durationSeconds,
      updatedAt: lesson.updatedAt,
      playableAt: lesson.playableAt,
      readyAt: lesson.readyAt,
      failedAt: lesson.failedAt,
      latest,
      events,
      renditions: renditions.sort(
        (a, b) => ALL_RENDITIONS.indexOf(a.name) - ALL_RENDITIONS.indexOf(b.name),
      ),
      chunks: chunkSummary,
      transcripts: transcriptRows,
    };
  }

  // --- Protected playback session -------------------------------------------

  async createPlaybackSession(
    institutionId: string,
    subject: PolicySubject,
    lessonId: string,
  ) {
    const row = await this.loadVisibleLesson(institutionId, subject, lessonId, true);
    const lesson = row.lesson;
    const allowed = await this.policy.can(subject, 'content:view', {
      type: 'section',
      sectionId: row.sectionId,
      branchId: row.sectionBranchId,
    });
    if (!allowed) {
      throw new ForbiddenException({
        title: 'Forbidden',
        detail: 'You are not enrolled in or assigned to this lesson section.',
        code: 'permission_denied',
      });
    }
    if (!PLAYBACK_STATUSES.includes(lesson.status) || !lesson.hlsMasterKey) {
      throw new ConflictException({
        title: 'Conflict',
        detail: `Lesson is ${lesson.status} and not playable yet.`,
        code: 'lesson_not_playable',
      });
    }
    const nowSeconds = Math.floor(Date.now() / 1000);
    const token = signPlaybackToken(this.signingSecret, {
      lid: lessonId,
      iid: institutionId,
      uid: subject.userId,
      exp: nowSeconds + this.playbackTokenTtl,
    });
    const transcriptRows = await this.db.withContext(institutionId, subject.userId, (tx) =>
      tx
        .select({
          language: transcripts.language,
          status: transcripts.status,
          provider: transcripts.provider,
        })
        .from(transcripts)
        .where(and(eq(transcripts.lessonId, lessonId), eq(transcripts.status, 'ready')))
        .orderBy(asc(transcripts.language)),
    );
    const renditions = await this.db.withContext(institutionId, subject.userId, (tx) =>
      tx
        .select({
          name: mediaRenditions.name,
          width: mediaRenditions.width,
          height: mediaRenditions.height,
          bandwidth: mediaRenditions.bandwidth,
        })
        .from(mediaRenditions)
        .where(and(eq(mediaRenditions.lessonId, lessonId), eq(mediaRenditions.status, 'ready'))),
    );
    return {
      lesson: toPublicLesson(lesson, { sectionName: row.sectionName }),
      playback: {
        token,
        expiresAt: new Date((nowSeconds + this.playbackTokenTtl) * 1000).toISOString(),
        masterPath: `/lessons/${lessonId}/playback/master.m3u8?token=${encodeURIComponent(token)}`,
        renditions: renditions
          .map((rendition) => ({
            ...rendition,
            url: `/lessons/${lessonId}/playback/${rendition.name}/index.m3u8`,
          }))
          .sort((a, b) => ALL_RENDITIONS.indexOf(a.name) - ALL_RENDITIONS.indexOf(b.name)),
        captions: transcriptRows.map((entry) => ({
          language: entry.language,
          label: entry.language.toUpperCase(),
          provider: entry.provider,
          path: this.artifactPath(
            institutionId,
            lessonId,
            'caption',
            `${entry.language}.vtt`,
            this.assetUrlTtl,
          ),
        })),
        posterPath: lesson.thumbnailKey
          ? this.artifactPath(institutionId, lessonId, 'poster', 'poster.jpg', this.assetUrlTtl)
          : null,
        spritePath: lesson.spriteKey
          ? this.artifactPath(institutionId, lessonId, 'sprite', 'sprite.jpg', this.assetUrlTtl)
          : null,
        spriteMeta: lesson.spriteMeta ?? null,
      },
    };
  }

  // --- Public signed playlist/segment/artifact endpoints --------------------

  async getMasterPlaylist(lessonId: string, token: string | undefined) {
    const payload = verifyPlaybackToken(this.signingSecret, token);
    if (!payload || payload.lid !== lessonId || !isUuid(payload.iid)) {
      throw new UnauthorizedException({
        title: 'Unauthorized',
        detail: 'Playback token is missing, invalid or expired.',
        code: 'playback_token_invalid',
      });
    }
    const lesson = await this.loadPlayableLesson(payload.iid, lessonId);
    const masterKey = lesson.hlsMasterKey ?? lessonMasterKey(payload.iid, lessonId);
    const content = await this.storageGetText(masterKey, 'Master playlist not found');
    const exp = Math.floor(Date.now() / 1000) + this.playlistUrlTtl;
    const tokenQuery = `token=${encodeURIComponent(token as string)}`;
    const rewritten = rewriteMasterPlaylist(content, (rendition) => {
      const current = Math.floor(Date.now() / 1000) + this.playlistUrlTtl;
      const safeExp = Math.max(exp, current);
      const signed = signedQuery(this.signingSecret, {
        lessonId,
        kind: 'playlist',
        name: rendition,
        exp: safeExp,
      });
      return `${signed}&${tokenQuery}`;
    });
    return rewritten;
  }

  async getRenditionPlaylist(
    lessonId: string,
    rendition: string,
    token: string | undefined,
    exp: string | undefined,
    sig: string | undefined,
  ) {
    const payload = verifyPlaybackToken(this.signingSecret, token);
    if (!payload || payload.lid !== lessonId || !isUuid(payload.iid)) {
      throw new UnauthorizedException({
        title: 'Unauthorized',
        detail: 'Playback token is missing, invalid or expired.',
        code: 'playback_token_invalid',
      });
    }
    if (!isRenditionName(rendition)) {
      throw new NotFoundException('Rendition not found');
    }
    const valid = verifyUrlSignature(this.signingSecret, {
      lessonId,
      kind: 'playlist',
      name: rendition,
      exp,
      sig,
    });
    if (!valid) {
      throw new ForbiddenException({
        title: 'Forbidden',
        detail: 'Playlist URL signature is invalid or expired.',
        code: 'playback_url_invalid',
      });
    }
    await this.loadPlayableLesson(payload.iid, lessonId);
    const key = renditionPlaylistKey(payload.iid, lessonId, rendition);
    const content = await this.storageGetText(key, 'Rendition playlist not found');
    const urlExp = Math.floor(Date.now() / 1000) + this.segmentUrlTtl;
    const tokenQuery = `token=${encodeURIComponent(token as string)}`;
    const rewritten = rewriteRenditionPlaylist(content, {
      segment: (name) =>
        `${signedQuery(this.signingSecret, {
          lessonId,
          kind: 'segment',
          name,
          exp: urlExp,
        })}&${tokenQuery}`,
      key: () =>
        `${signedQuery(this.signingSecret, {
          lessonId,
          kind: 'key',
          name: 'key.bin',
          exp: urlExp,
        })}&${tokenQuery}`,
    });
    return rewritten;
  }

  async getSegment(
    lessonId: string,
    rendition: string,
    segment: string,
    token: string | undefined,
    exp: string | undefined,
    sig: string | undefined,
  ) {
    const payload = verifyPlaybackToken(this.signingSecret, token);
    if (!payload || payload.lid !== lessonId || !isUuid(payload.iid)) {
      throw new UnauthorizedException({
        title: 'Unauthorized',
        detail: 'Playback token is missing, invalid or expired.',
        code: 'playback_token_invalid',
      });
    }
    if (!isRenditionName(rendition)) throw new NotFoundException('Rendition not found');
    const isKey = segment === 'key.bin';
    const segmentPattern = /^chunk-\d+-\d{5}\.ts$/;
    if (!isKey && !segmentPattern.test(segment)) {
      throw new NotFoundException('Segment not found');
    }
    const kind: SignedUrlKind = isKey ? 'key' : 'segment';
    const valid = verifyUrlSignature(this.signingSecret, {
      lessonId,
      kind,
      name: segment,
      exp,
      sig,
    });
    if (!valid) {
      throw new ForbiddenException({
        title: 'Forbidden',
        detail: 'Segment URL signature is invalid or expired.',
        code: 'playback_url_invalid',
      });
    }
    await this.loadPlayableLesson(payload.iid, lessonId);
    if (isKey) {
      const rows = await this.db.withContext(payload.iid, payload.uid, (tx) =>
        tx
          .select({ key: mediaRenditions.encryptionKeyEncrypted })
          .from(mediaRenditions)
          .where(
            and(
              eq(mediaRenditions.lessonId, lessonId),
              eq(mediaRenditions.name, rendition as RenditionName),
            ),
          )
          .limit(1),
      );
      const encrypted = rows[0]?.key;
      if (!encrypted) throw new NotFoundException('Encryption key not found');
      const hex = this.crypto.decryptSecret(encrypted);
      const keyBytes = Buffer.from(hex, 'hex');
      if (keyBytes.length !== 16) throw new NotFoundException('Encryption key not found');
      return { kind: 'key' as const, buffer: keyBytes };
    }
    const storageKey = renditionSegmentKey(
      payload.iid,
      lessonId,
      rendition,
      segment,
    );
    const exists = await this.storage.driver.exists(storageKey);
    if (!exists) throw new NotFoundException('Segment not found');
    const stream = await this.storage.driver.getStream(storageKey);
    return { kind: 'segment' as const, stream };
  }

  async getSignedArtifact(
    lessonId: string,
    file: string,
    institutionId: string | undefined,
    exp: string | undefined,
    sig: string | undefined,
  ) {
    let kind: SignedUrlKind;
    if (file === 'poster.jpg') kind = 'poster';
    else if (file === 'sprite.jpg') kind = 'sprite';
    else if (/^[a-z]{2,8}\.vtt$/.test(file)) kind = 'caption';
    else throw new NotFoundException('Asset not found');
    if (!isUuid(institutionId)) {
      throw new ForbiddenException({
        title: 'Forbidden',
        detail: 'Asset URL is missing its institution context.',
        code: 'playback_url_invalid',
      });
    }
    const valid = verifyUrlSignature(this.signingSecret, {
      lessonId,
      kind,
      name: file,
      exp,
      sig,
    });
    if (!valid) {
      throw new ForbiddenException({
        title: 'Forbidden',
        detail: 'Asset URL signature is invalid or expired.',
        code: 'playback_url_invalid',
      });
    }
    const exists = await this.db.withContext(institutionId, undefined, async (tx) => {
      const [row] = await tx
        .select({ id: lessons.id })
        .from(lessons)
        .where(
          and(
            eq(lessons.id, lessonId),
            eq(lessons.institutionId, institutionId),
            isNull(lessons.discardedAt),
          ),
        )
        .limit(1);
      return Boolean(row);
    });
    if (!exists) throw new NotFoundException('Lesson not found');
    let key: string;
    let contentType: string;
    if (kind === 'poster') {
      key = posterKey(institutionId, lessonId);
      contentType = 'image/jpeg';
    } else if (kind === 'sprite') {
      key = spriteKey(institutionId, lessonId);
      contentType = 'image/jpeg';
    } else {
      const language = file.replace(/\.vtt$/, '');
      key = captionsKey(institutionId, lessonId, language);
      contentType = 'text/vtt; charset=utf-8';
    }
    if (!(await this.storage.driver.exists(key))) throw new NotFoundException('Asset not found');
    if (kind === 'caption') {
      const text = await this.storageGetText(key, 'Asset not found');
      return { kind, text, contentType };
    }
    const stream = await this.storage.driver.getStream(key);
    return { kind, stream, contentType };
  }

  // --- Admin processing issues ------------------------------------------------

  async listIssues(institutionId: string, subject: PolicySubject) {
    return this.pipeline.listIssues(institutionId, subject);
  }

  async retryLesson(
    institutionId: string,
    actorUserId: string,
    subject: PolicySubject,
    lessonId: string,
  ) {
    await this.assertCanManageLesson(institutionId, subject, lessonId);
    await this.pipeline.retryLesson(institutionId, actorUserId, lessonId);
    return { lessonId, retried: true };
  }

  async discardLesson(
    institutionId: string,
    actorUserId: string,
    subject: PolicySubject,
    lessonId: string,
  ) {
    await this.assertCanManageLesson(institutionId, subject, lessonId);
    await this.pipeline.discardLesson(institutionId, actorUserId, lessonId);
    return { lessonId, discarded: true };
  }

  /**
   * Uploaders (teacher: own sections, TA: assigned sections, owner/admin: all)
   * may act on processing issues only for lessons in sections they can manage.
   */
  private async assertCanManageLesson(
    institutionId: string,
    subject: PolicySubject,
    lessonId: string,
  ): Promise<void> {
    const rows = await this.db.withContext(institutionId, subject.userId, (tx) =>
      tx
        .select({ sectionId: lessons.sectionId })
        .from(lessons)
        .where(and(eq(lessons.id, lessonId), eq(lessons.institutionId, institutionId)))
        .limit(1),
    );
    const sectionId = rows[0]?.sectionId;
    if (!sectionId) throw new NotFoundException('Lesson not found');
    const allowed = await this.policy.can(subject, 'content:upload', {
      type: 'section',
      sectionId,
    });
    if (!allowed) {
      throw new ForbiddenException({
        title: 'Forbidden',
        detail: 'You do not have permission to manage processing issues for this section.',
        code: 'permission_denied',
      });
    }
  }

  // --- Helpers ---------------------------------------------------------------

  private async loadVisibleLesson(
    institutionId: string,
    subject: PolicySubject,
    lessonId: string,
    allowProcessingForStaff: boolean,
  ) {
    const isStaff = Boolean(subject.scopes['content:upload']);
    const rows = await this.db.withContext(institutionId, subject.userId, (tx) =>
      tx
        .select({
          lesson: lessons,
          sectionId: sections.id,
          sectionName: sections.name,
          sectionBranchId: sections.branchId,
          courseTitle: courses.title,
        })
        .from(lessons)
        .innerJoin(sections, eq(sections.id, lessons.sectionId))
        .innerJoin(courses, eq(courses.id, sections.courseId))
        .where(
          and(
            eq(lessons.id, lessonId),
            eq(lessons.institutionId, institutionId),
            isNull(lessons.deletedAt),
            isNull(lessons.discardedAt),
            visibleSectionsWhere(subject),
          ),
        )
        .limit(1),
    );
    const row = rows[0];
    if (!row) throw new NotFoundException('Lesson not found');
    const isCreator = row.lesson.createdByUserId === subject.userId;
    if (!isStaff && !isCreator) {
      if (!PLAYBACK_STATUSES.includes(row.lesson.status)) {
        throw new NotFoundException('Lesson not found');
      }
    } else if (!allowProcessingForStaff && !PLAYBACK_STATUSES.includes(row.lesson.status)) {
      throw new NotFoundException('Lesson not found');
    }
    return row;
  }

  private async loadPlayableLesson(institutionId: string, lessonId: string) {
    const rows = await this.db.withContext(institutionId, undefined, (tx) =>
      tx.select().from(lessons).where(eq(lessons.id, lessonId)).limit(1),
    );
    const lesson = rows[0];
    if (!lesson || lesson.discardedAt || lesson.deletedAt) {
      throw new NotFoundException('Lesson not found');
    }
    if (!PLAYBACK_STATUSES.includes(lesson.status)) {
      throw new ConflictException({
        title: 'Conflict',
        detail: `Lesson is ${lesson.status} and not playable.`,
        code: 'lesson_not_playable',
      });
    }
    return lesson;
  }

  private async storageGetText(key: string, notFoundMessage: string): Promise<string> {
    if (!(await this.storage.driver.exists(key))) {
      throw new NotFoundException(notFoundMessage);
    }
    return readStreamText(await this.storage.driver.getStream(key));
  }

  private artifactPath(
    institutionId: string,
    lessonId: string,
    kind: Exclude<SignedUrlKind, 'playlist' | 'segment' | 'key'>,
    name: string,
    ttlSeconds: number,
  ): string {
    const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
    const query = signedQuery(this.signingSecret, { lessonId, kind, name, exp });
    return `/lessons/${lessonId}/assets/${name}?iid=${institutionId}&${query}`;
  }
}

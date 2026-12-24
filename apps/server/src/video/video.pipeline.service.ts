import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  institutions,
  lessons,
  mediaAssets,
  mediaRenditions,
  sections,
  storageBlobs,
  transcodeChunks,
  transcripts,
  uploads,
  type DatabaseTransaction,
  type LessonStatus,
  type MediaAssetStatus,
  type RenditionName,
  type SpriteMetadata,
  type TranscriptSegment,
  visibleSectionsWhere,
} from '@learnloop/db';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { AuditService } from '../audit/audit.service';
import { CryptoService } from '../auth/crypto.service';
import type { Env } from '../config/env';
import { DatabaseService } from '../database/database.service';
import { MediaLifecycleRegistry, type UploadLifecycleEvent } from '../media/media-lifecycle';
import type { PolicySubject } from '../permissions/policy.types';
import { StorageService } from '../storage/storage.service';
import { FfmpegRunner } from './ffmpeg.runner';
import { TenantConcurrencyLimiter } from './tenant.limiter';
import {
  ALL_RENDITIONS,
  RENDITION_LADDER,
  VIDEO_JOB_NAMES,
  captionsKey,
  extractedAudioKey,
  chunkPlaylistKey,
  chunkTempPrefix,
  lessonMasterKey,
  posterKey,
  progressiveRenditionName,
  renditionBandwidth,
  renditionPlaylistKey,
  renditionSegmentKey,
  renditionWidth,
  selectRenditions,
  spriteKey,
  parseRenditionSetting,
  type ChunkJobData,
  type ExtractAudioJobData,
  type FinalizeLessonJobData,
  type PosterJobData,
  type ProbeJobData,
  type RenditionJobData,
  type SpriteJobData,
  type TranscribeJobData,
  type VideoJobBase,
} from './video.constants';
import {
  PermanentVideoError,
  RetryableVideoError,
  errorCodeOf,
  errorMessageOf,
  isPermanentVideoError,
} from './video.errors';
import { VideoProgressService } from './video.progress.service';
import { VideoQueueService } from './video.queue';
import {
  buildMasterPlaylist,
  buildVtt,
  assembleRenditionPlaylist,
  computeChunkBoundaries,
  parseChunkPlaylist,
  parseVtt,
  type TranscriptSegmentInput,
} from './video.utils';

const PROGRESSABLE_STATUSES: LessonStatus[] = ['processing', 'playable'];

function ageMs(ms: number): string {
  return `${(ms / 1000).toFixed(3)}`;
}

async function readText(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const raw of stream) {
    chunks.push(Buffer.isBuffer(raw) ? raw : Buffer.from(raw as unknown as Uint8Array));
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function streamToFile(stream: NodeJS.ReadableStream, target: string): Promise<void> {
  await pipeline(stream, createWriteStream(target));
}

function mediaCachePath(blobId: string): string {
  return path.join(os.tmpdir(), 'learnloop-media-cache', blobId, 'source');
}

/**
 * Video pipeline worker logic (Phase 3, Modules 2 & 3):
 *
 *  - upload lifecycle integration: uploading -> quarantined -> processing
 *  - probe (ffprobe) and GOP-aligned chunk planning
 *  - idempotent chunk transcode (temp prefix -> commit) with per-tenant leases
 *  - progressive HLS assembly (360p first -> playable, all rungs -> ready)
 *  - poster + seek-preview sprite sheet
 *  - audio extraction -> Whisper -> WebVTT -> transcripts
 *  - retryable/permanent error handling, admin retry/discard
 */
@Injectable()
export class VideoPipelineService {
  private readonly logger = new Logger(VideoPipelineService.name);
  private readonly isProduction: boolean;
  private readonly chunkSeconds: number;
  private readonly segmentSeconds: number;
  private readonly configuredRenditions: RenditionName[];
  private readonly encryptionEnabled: boolean;
  private readonly maxSpriteFrames: number;
  private readonly transcodeTimeoutMs: number;
  private readonly ioTimeoutMs: number;
  private readonly probeTimeoutMs: number;
  private readonly whisperUrl: string;
  private readonly whisperModel: string;
  private readonly whisperLanguage: string;
  private readonly whisperTimeoutMs: number;
  private readonly pipelineAttempts: number;

  constructor(
    private readonly db: DatabaseService,
    private readonly storage: StorageService,
    private readonly audit: AuditService,
    private readonly runner: FfmpegRunner,
    private readonly queues: VideoQueueService,
    private readonly progress: VideoProgressService,
    private readonly limiter: TenantConcurrencyLimiter,
    private readonly crypto: CryptoService,
    private readonly lifecycle: MediaLifecycleRegistry,
    config: ConfigService<Env, true>,
  ) {
    this.lifecycle.register((event) => this.onUploadLifecycle(event));
    this.isProduction = config.get('NODE_ENV', { infer: true }) === 'production';
    this.chunkSeconds = config.get('HLS_CHUNK_SECONDS', { infer: true });
    this.segmentSeconds = config.get('HLS_SEGMENT_SECONDS', { infer: true });
    this.configuredRenditions = parseRenditionSetting(config.get('HLS_RENDITIONS', { infer: true }));
    this.encryptionEnabled = config.get('HLS_ENCRYPTION', { infer: true }) === 'aes128';
    this.maxSpriteFrames = config.get('HLS_SPRITE_MAX_FRAMES', { infer: true });
    this.transcodeTimeoutMs = config.get('FFMPEG_TRANSCODE_TIMEOUT_MS', { infer: true });
    this.ioTimeoutMs = config.get('FFMPEG_IO_TIMEOUT_MS', { infer: true });
    this.probeTimeoutMs = config.get('FFMPEG_PROBE_TIMEOUT_MS', { infer: true });
    this.whisperUrl = config.get('WHISPER_URL', { infer: true }).replace(/\/$/, '');
    this.whisperModel = config.get('WHISPER_MODEL', { infer: true });
    this.whisperLanguage = config.get('WHISPER_LANGUAGE', { infer: true });
    this.whisperTimeoutMs = config.get('WHISPER_TIMEOUT_MS', { infer: true });
    this.pipelineAttempts = config.get('VIDEO_PIPELINE_ATTEMPTS', { infer: true });
  }

  // --- Upload lifecycle hook -------------------------------------------------

  async onUploadLifecycle(event: UploadLifecycleEvent): Promise<void> {
    if (!event.uploadSessionId && !event.uploadId) return;
    const lesson = await this.db.withContext(event.institutionId, undefined, async (tx) => {
      const condition = event.uploadId
        ? sql`(${lessons.uploadSessionId} = ${event.uploadSessionId ?? null} or ${lessons.uploadId} = ${event.uploadId})`
        : eq(lessons.uploadSessionId, event.uploadSessionId as string);
      const [row] = await tx
        .select()
        .from(lessons)
        .where(and(eq(lessons.institutionId, event.institutionId), condition))
        .limit(1);
      return row;
    });
    if (!lesson) return;

    if (event.phase === 'quarantined') {
      await this.db.withContext(event.institutionId, undefined, async (tx) => {
        const [current] = await tx
          .select({ status: lessons.status })
          .from(lessons)
          .where(eq(lessons.id, lesson.id))
          .limit(1);
        if (!current || current.status !== 'uploading') return;
        await tx
          .update(lessons)
          .set({
            status: 'quarantined',
            uploadId: event.uploadId ?? lesson.uploadId,
            processingStage: 'quarantined',
            updatedAt: new Date(),
          })
          .where(eq(lessons.id, lesson.id));
      });
      await this.publish(event.institutionId, lesson.id, 'quarantined', 2, true);
      return;
    }

    if (event.phase === 'infected') {
      await this.db.withContext(event.institutionId, undefined, async (tx) => {
        await tx
          .update(lessons)
          .set({
            status: 'infected',
            errorCode: 'infected',
            errorMessage: event.note ?? 'Quarantine scan detected malware.',
            processingStage: 'infected',
            processingPercent: 100,
            failedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(lessons.id, lesson.id));
        await this.audit.record(
          {
            institutionId: event.institutionId,
            actorUserId: null,
            action: 'video.lesson_infected',
            entityType: 'lesson',
            entityId: lesson.id,
            metadata: { uploadId: event.uploadId ?? null, note: event.note ?? null },
          },
          tx,
        );
      });
      await this.publish(event.institutionId, lesson.id, 'infected', 100, true);
      return;
    }

    if (event.phase === 'rejected') {
      await this.db.withContext(event.institutionId, undefined, async (tx) => {
        await tx
          .update(lessons)
          .set({
            status: 'failed',
            errorCode: 'upload_rejected',
            errorMessage: event.note ?? 'Upload was rejected during verification.',
            processingStage: 'failed',
            failedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(lessons.id, lesson.id));
      });
      await this.publish(event.institutionId, lesson.id, 'failed', 100, true);
      return;
    }

    if (event.phase !== 'clean' || !event.upload) return;
    const upload = event.upload;
    if (!upload.blobId) return;

    const shouldEnqueue = await this.db.withContext(
      event.institutionId,
      undefined,
      async (tx) => {
        await tx.execute(sql`select id from lessons where id = ${lesson.id} for update`);
        const [current] = await tx.select().from(lessons).where(eq(lessons.id, lesson.id)).limit(1);
        if (!current) return null;
        if (current.discardedAt || current.deletedAt) return null;
        if (current.status !== 'uploading' && current.status !== 'quarantined') {
          // Already processing/playable/ready/failed: keep state, just ensure links.
          return null;
        }
        const blobAlreadyHeld = Boolean(current.blobId);
        if (!blobAlreadyHeld) {
          await tx
            .update(storageBlobs)
            .set({ refCount: sql`${storageBlobs.refCount} + 1`, orphanedAt: null })
            .where(eq(storageBlobs.id, upload.blobId as string));
        }
        await tx
          .update(mediaAssets)
          .set({
            uploadId: upload.id,
            blobId: upload.blobId,
            sha256: upload.sha256,
            sizeBytes: upload.sizeBytes,
            mimeType: upload.mimeType,
            status: 'pending',
            updatedAt: new Date(),
          })
          .where(eq(mediaAssets.id, current.assetId));
        await tx
          .update(lessons)
          .set({
            uploadId: upload.id,
            uploadSessionId: upload.uploadSessionId ?? current.uploadSessionId,
            blobId: upload.blobId,
            status: 'processing',
            processingStage: 'queued',
            processingPercent: 1,
            errorCode: null,
            errorMessage: null,
            updatedAt: new Date(),
          })
          .where(eq(lessons.id, current.id));
        await this.audit.record(
          {
            institutionId: event.institutionId,
            actorUserId: current.createdByUserId,
            action: 'video.lesson_processing_started',
            entityType: 'lesson',
            entityId: current.id,
            metadata: { uploadId: upload.id, sha256: upload.sha256, blobId: upload.blobId },
          },
          tx,
        );
        return current;
      },
    );
    if (!shouldEnqueue) return;
    const plan = await this.db.withContext(event.institutionId, undefined, (tx) =>
      tx
        .select({ plan: institutions.plan })
        .from(institutions)
        .where(eq(institutions.id, event.institutionId))
        .limit(1),
    );
    const priority = planPriorityValue(plan[0]?.plan);
    await this.queues.enqueueProbe(
      {
        institutionId: event.institutionId,
        lessonId: lesson.id,
        assetId: lesson.assetId,
        ...(event.correlationId ? { correlationId: event.correlationId } : {}),
      },
      priority,
    );
    await this.publish(event.institutionId, lesson.id, 'queued', 1, true);
  }

  // --- Probe -----------------------------------------------------------------

  async processProbe(data: ProbeJobData, onProgress: (percent: number) => void): Promise<void> {
    const lesson = await this.loadLessonOrThrow(data.institutionId, data.lessonId);
    if (lesson.discardedAt || lesson.deletedAt) return;
    if (lesson.status === 'failed' && lesson.errorCode === 'discarded') return;
    await this.publish(data.institutionId, data.lessonId, 'probing', 3, true);
    onProgress(3);

    const { asset, blob } = await this.loadAssetWithBlob(data.institutionId, data.assetId);
    const sourcePath = await this.materializeSource(blob.id, blob.storageKey, asset.mimeType);
    let probed: Awaited<ReturnType<FfmpegRunner['probe']>>;
    try {
      probed = await this.runner.probe(sourcePath);
    } catch (error) {
      await this.updateAsset(data.institutionId, data.assetId, {
        status: 'failed',
      });
      throw error;
    }
    const durationMs = Math.round(probed.durationSeconds * 1000);
    const keyframes = await this.runner.keyframeTimes(sourcePath, this.probeTimeoutMs);
    const boundaries = computeChunkBoundaries(durationMs, keyframes, this.chunkSeconds * 1000);
    const renditions = selectRenditions(probed.video?.height ?? null, this.configuredRenditions);
    const progressive = progressiveRenditionName(renditions);

    await this.db.withContext(data.institutionId, undefined, async (tx) => {
      await tx.execute(sql`select id from lessons where id = ${data.lessonId} for update`);
      const [current] = await tx.select().from(lessons).where(eq(lessons.id, data.lessonId)).limit(1);
      if (!current || current.discardedAt || current.deletedAt) return;
      await tx
        .update(mediaAssets)
        .set({
          status: 'probed' as MediaAssetStatus,
          durationSeconds: probed.durationSeconds,
          width: probed.video?.width ?? null,
          height: probed.video?.height ?? null,
          videoCodec: probed.video?.codecName ?? null,
          audioCodec: probed.audio?.codecName ?? null,
          frameRate: probed.video?.frameRate ?? null,
          probe: probed.raw,
          updatedAt: new Date(),
        })
        .where(eq(mediaAssets.id, data.assetId));
      await tx
        .update(lessons)
        .set({
          durationSeconds: probed.durationSeconds,
          processingStage: 'planning',
          processingPercent: 6,
          updatedAt: new Date(),
        })
        .where(eq(lessons.id, data.lessonId));

      for (const spec of renditions) {
        const width = renditionWidth(
          probed.video?.width ?? 1280,
          probed.video?.height ?? 720,
          spec.height,
        );
        let encryptionKeyEncrypted: string | null = null;
        if (this.encryptionEnabled) {
          const existing = await tx
            .select({ key: mediaRenditions.encryptionKeyEncrypted })
            .from(mediaRenditions)
            .where(
              and(
                eq(mediaRenditions.lessonId, data.lessonId),
                eq(mediaRenditions.name, spec.name),
              ),
            )
            .limit(1);
          encryptionKeyEncrypted =
            existing[0]?.key ??
            this.crypto.encryptSecret(randomUUID().replace(/-/g, '').slice(0, 32));
        }
        await tx
          .insert(mediaRenditions)
          .values({
            institutionId: data.institutionId,
            lessonId: data.lessonId,
            name: spec.name,
            width,
            height: spec.height,
            bandwidth: renditionBandwidth(spec),
            status: 'pending',
            encryptionKeyEncrypted,
          })
          .onConflictDoUpdate({
            target: [mediaRenditions.lessonId, mediaRenditions.name],
            set: {
              width,
              height: spec.height,
              bandwidth: renditionBandwidth(spec),
              ...(encryptionKeyEncrypted ? { encryptionKeyEncrypted } : {}),
              updatedAt: new Date(),
            },
          });
        for (const boundary of boundaries) {
          await tx
            .insert(transcodeChunks)
            .values({
              institutionId: data.institutionId,
              lessonId: data.lessonId,
              rendition: spec.name,
              chunkIndex: boundary.index,
              startMs: boundary.startMs,
              endMs: boundary.endMs,
              status: 'pending',
            })
            .onConflictDoNothing({
              target: [transcodeChunks.lessonId, transcodeChunks.rendition, transcodeChunks.chunkIndex],
            });
        }
      }
    });

    await this.db.withContext(data.institutionId, undefined, async (tx) => {
      await tx
        .update(lessons)
        .set({
          processingStage: 'transcoding',
          processingPercent: Math.max(6, 8),
          updatedAt: new Date(),
        })
        .where(and(eq(lessons.id, data.lessonId), inArray(lessons.status, ['processing', 'playable'])));
    });

    const plan = await this.db.withContext(data.institutionId, undefined, (tx) =>
      tx
        .select({ plan: institutions.plan })
        .from(institutions)
        .where(eq(institutions.id, data.institutionId))
        .limit(1),
    );
    const priority = planPriorityValue(plan[0]?.plan);
    await this.queues.enqueuePipelineFlow(
      {
        institutionId: data.institutionId,
        lessonId: data.lessonId,
        assetId: data.assetId,
        ...(data.correlationId ? { correlationId: data.correlationId } : {}),
      },
      {
        renditions: renditions.map((spec) => ({
          rendition: spec.name,
          chunks: boundaries.map((boundary) => ({
            chunkIndex: boundary.index,
            startMs: boundary.startMs,
            endMs: boundary.endMs,
          })),
        })),
        progressiveRendition: progressive,
        renditionsMetadata: renditions,
      },
      priority,
    );
    await this.publish(data.institutionId, data.lessonId, 'transcoding', 10, false);
    onProgress(10);
  }

  // --- Chunk transcode -------------------------------------------------------

  async processChunk(data: ChunkJobData, onProgress: (percent: number) => void): Promise<void> {
    const rendition = data.rendition;
    const chunkIndex = data.chunkIndex;
    const lesson = await this.loadLessonOrThrow(data.institutionId, data.lessonId);
    if (lesson.discardedAt || lesson.deletedAt || lesson.status === 'infected') return;

    const chunk = await this.db.withContext(data.institutionId, undefined, async (tx) => {
      const [row] = await tx
        .select()
        .from(transcodeChunks)
        .where(
          and(
            eq(transcodeChunks.lessonId, data.lessonId),
            eq(transcodeChunks.rendition, rendition),
            eq(transcodeChunks.chunkIndex, chunkIndex),
          ),
        )
        .limit(1);
      return row;
    });
    if (!chunk) {
      throw new PermanentVideoError('invalid_media', `Chunk ${chunkIndex} (${rendition}) was not planned`);
    }
    if (chunk.status === 'ready' && chunk.storageKey) {
      if (await this.storage.driver.exists(chunk.storageKey)) {
        // Idempotent retry: the chunk already committed to final storage.
        onProgress(100);
        return;
      }
    }

    const { asset, blob } = await this.loadAssetWithBlob(data.institutionId, data.assetId);
    const spec = RENDITION_LADDER[rendition];
    if (!spec) throw new PermanentVideoError('invalid_media', `Unknown rendition ${rendition}`);
    const sourceWidth = asset.width ?? 1280;
    const sourceHeight = asset.height ?? 720;
    const width = renditionWidth(sourceWidth, sourceHeight, spec.height);
    const hasAudio = Boolean(asset.audioCodec);
    const sourcePath = await this.materializeSource(blob.id, blob.storageKey, asset.mimeType);

    const releaseLease = await this.limiter.acquire(data.institutionId);
    const workdir = await mkdtemp(path.join(os.tmpdir(), `learnloop-chunk-${chunkIndex}-`));
    const tempToken = randomUUID().slice(0, 8);
    const tempPrefix = chunkTempPrefix(data.institutionId, data.lessonId, tempToken);
    let lastReported = -1;
    let lastLessonRefresh = 0;
    const uploadedTempKeys: string[] = [];
    try {
      await this.db.withContext(data.institutionId, undefined, async (tx) => {
        await tx
          .update(transcodeChunks)
          .set({
            status: 'processing',
            attempts: sql`${transcodeChunks.attempts} + 1`,
            progress: 0,
            errorCode: null,
            errorMessage: null,
            startedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(transcodeChunks.id, chunk.id));
      });
      await this.publish(data.institutionId, data.lessonId, 'transcoding', 10, false);

      let keyPath: string | null = null;
      let keyInfoPath: string | null = null;
      if (this.encryptionEnabled) {
        const [renditionRow] = await this.db.withContext(data.institutionId, undefined, (tx) =>
          tx
            .select()
            .from(mediaRenditions)
            .where(
              and(
                eq(mediaRenditions.lessonId, data.lessonId),
                eq(mediaRenditions.name, rendition),
              ),
            )
            .limit(1),
        );
        if (!renditionRow?.encryptionKeyEncrypted) {
          throw new PermanentVideoError('artifact_failed', 'Missing HLS encryption key for rendition');
        }
        const keyHex = this.crypto.decryptSecret(renditionRow.encryptionKeyEncrypted);
        const keyBytes = Buffer.from(keyHex, 'hex');
        if (keyBytes.length !== 16) {
          throw new PermanentVideoError('artifact_failed', 'Invalid HLS AES-128 key length');
        }
        keyPath = path.join(workdir, 'key.bin');
        await writeFile(keyPath, keyBytes);
        const iv = Buffer.from(
          this.crypto
            .sha256Hex(`${data.lessonId}:${rendition}:${chunkIndex}`)
            .slice(0, 32),
          'hex',
        );
        keyInfoPath = path.join(workdir, 'key-info.txt');
        // FFmpeg expects the hex IV without a 0x prefix in key-info files and
        // writes `IV=0x...` into the playlist itself.
        await writeFile(keyInfoPath, `key.bin\n${keyPath}\n${iv.toString('hex')}\n`, 'utf8');
      }

      const segmentPattern = `chunk-${chunkIndex}-%05d.ts`;
      const playlistPath = path.join(workdir, 'index.m3u8');
      const fps = asset.frameRate && asset.frameRate > 0 ? asset.frameRate : 25;
      const gop = Math.max(1, Math.round(fps * this.segmentSeconds));
      const startSeconds = chunk.startMs / 1000;
      const clipSeconds = Math.max(0.1, (chunk.endMs - chunk.startMs) / 1000);
      const args: string[] = [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-nostdin',
        '-ss',
        ageMs(chunk.startMs),
        '-t',
        ageMs(chunk.endMs - chunk.startMs),
        '-i',
        sourcePath,
        '-progress',
        'pipe:1',
        '-nostats',
        '-vf',
        `scale=${width}:${spec.height}:flags=bicubic,setsar=1`,
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-profile:v',
        'main',
        '-pix_fmt',
        'yuv420p',
        '-b:v',
        `${spec.videoBitrateKbps}k`,
        '-maxrate',
        `${Math.round(spec.videoBitrateKbps * 1.2)}k`,
        '-bufsize',
        `${spec.videoBitrateKbps * 2}k`,
        '-g',
        String(gop),
        '-keyint_min',
        String(gop),
        '-sc_threshold',
        '0',
        '-force_key_frames',
        `expr:gte(t,n_forced*${this.segmentSeconds})`,
      ];
      if (hasAudio) {
        args.push(
          '-c:a',
          'aac',
          '-b:a',
          `${spec.audioBitrateKbps}k`,
          '-ac',
          '2',
          '-ar',
          '48000',
        );
      } else {
        args.push('-an');
      }
      args.push(
        '-f',
        'hls',
        '-hls_time',
        String(this.segmentSeconds),
        '-hls_playlist_type',
        'vod',
        '-hls_list_size',
        '0',
        '-hls_flags',
        'independent_segments',
        '-hls_segment_filename',
        path.join(workdir, segmentPattern),
      );
      if (keyInfoPath) args.push('-hls_key_info_file', keyInfoPath);
      args.push(playlistPath);

      await this.runner.run({
        args,
        timeoutMs: this.transcodeTimeoutMs,
        durationMs: chunk.endMs - chunk.startMs,
        onProgress: (percent) => {
          const clamped = Math.max(0, Math.min(99, Math.round(percent)));
          if (clamped >= lastReported + 10) {
            lastReported = clamped;
            void this.updateChunkProgress(data.institutionId, chunk.id, data.lessonId, clamped);
            if (Date.now() - lastLessonRefresh >= 500) {
              lastLessonRefresh = Date.now();
              void this.refreshLessonProgress(data.institutionId, data.lessonId, 'transcoding');
            }
            onProgress(clamped);
          }
        },
      });

      const playlist = await readFile(playlistPath, 'utf8');
      const parsed = parseChunkPlaylist(playlist);
      if (parsed.segments.length === 0) {
        throw new RetryableVideoError('transcode_failed', 'ffmpeg produced an empty chunk playlist');
      }

      // Every segment referenced by the playlist must have been written locally;
      // FFmpeg can exit 0 with a partial playlist after a muxer error, so verify
      // before uploading anything.
      for (const segment of parsed.segments) {
        const basename = path.basename(segment.uri.split('?')[0]);
        const info = await stat(path.join(workdir, basename)).catch(() => null);
        if (!info || !info.isFile() || info.size === 0) {
          throw new RetryableVideoError(
            'transcode_failed',
            `ffmpeg did not write HLS segment ${basename}`,
          );
        }
      }

      // Upload to the temp prefix first, then commit each object to its final key.
      const uploadedTemps: Array<{ tempKey: string; finalKey: string; file: string; contentType: string }> = [];
      for (const segment of parsed.segments) {
        const basename = path.basename(segment.uri.split('?')[0]);
        const local = path.join(workdir, basename);
        const tempKey = `${tempPrefix}/${rendition}/${chunkIndex}/${basename}`;
        const finalKey = renditionSegmentKey(data.institutionId, data.lessonId, rendition, basename);
        await this.storage.driver.putStream(tempKey, createReadStream(local), {
          contentType: 'video/mp2t',
        });
        uploadedTempKeys.push(tempKey);
        uploadedTemps.push({ tempKey, finalKey, file: local, contentType: 'video/mp2t' });
      }
      const tempPlaylistKey = `${tempPrefix}/${rendition}/${chunkIndex}/index.m3u8`;
      const finalPlaylistKey = chunkPlaylistKey(
        data.institutionId,
        data.lessonId,
        rendition,
        chunkIndex,
      );
      await this.storage.driver.putStream(tempPlaylistKey, createReadStream(playlistPath), {
        contentType: 'application/vnd.apple.mpegurl',
      });
      uploadedTempKeys.push(tempPlaylistKey);
      for (const entry of uploadedTemps) {
        if (await this.storage.driver.exists(entry.finalKey)) {
          await this.storage.driver.delete(entry.finalKey).catch(() => undefined);
        }
        await this.storage.driver.move(entry.tempKey, entry.finalKey);
      }
      if (await this.storage.driver.exists(finalPlaylistKey)) {
        await this.storage.driver.delete(finalPlaylistKey).catch(() => undefined);
      }
      await this.storage.driver.move(tempPlaylistKey, finalPlaylistKey);

      await this.db.withContext(data.institutionId, undefined, async (tx) => {
        await tx
          .update(transcodeChunks)
          .set({
            status: 'ready',
            progress: 100,
            storageKey: finalPlaylistKey,
            errorCode: null,
            errorMessage: null,
            readyAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(transcodeChunks.id, chunk.id));
      });
      await this.refreshLessonProgress(data.institutionId, data.lessonId, 'transcoding');
      onProgress(100);
    } catch (error) {
      for (const tempKey of uploadedTempKeys) {
        await this.storage.driver.delete(tempKey).catch(() => undefined);
      }
      await this.cleanupTempPrefix(tempPrefix).catch(() => undefined);
      throw error;
    } finally {
      await releaseLease();
      await rm(workdir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  // --- Finalize rendition / progressive publication ---------------------------

  async processFinalizeRendition(
    data: RenditionJobData,
    onProgress: (percent: number) => void,
  ): Promise<void> {
    const lesson = await this.loadLessonOrThrow(data.institutionId, data.lessonId);
    if (lesson.discardedAt || lesson.deletedAt || lesson.status === 'infected') return;
    const renditionName = data.rendition;

    const renditionRows = await this.db.withContext(data.institutionId, undefined, (tx) =>
      tx
        .select()
        .from(mediaRenditions)
        .where(eq(mediaRenditions.lessonId, data.lessonId)),
    );
    const renditionRow = renditionRows.find((row) => row.name === renditionName);
    if (!renditionRow) {
      throw new PermanentVideoError('invalid_media', `Rendition ${renditionName} was not planned`);
    }
    const chunks = await this.db.withContext(data.institutionId, undefined, (tx) =>
      tx
        .select()
        .from(transcodeChunks)
        .where(
          and(
            eq(transcodeChunks.lessonId, data.lessonId),
            eq(transcodeChunks.rendition, renditionName),
          ),
        )
        .orderBy(asc(transcodeChunks.chunkIndex)),
    );
    const missing = chunks.filter((chunk) => chunk.status !== 'ready' || !chunk.storageKey);
    if (missing.length > 0) {
      throw new RetryableVideoError(
        'transcode_failed',
        `Rendition ${renditionName} has ${missing.length} unfinished chunk(s)`,
      );
    }

    const playlistKey = renditionPlaylistKey(data.institutionId, data.lessonId, renditionName);
    const playlistExists = await this.storage.driver.exists(playlistKey);
    if (!playlistExists) {
      const assembledChunks: Array<{ index: number; content: string }> = [];
      for (const chunk of chunks) {
        const content = await readText(await this.storage.driver.getStream(chunk.storageKey as string));
        assembledChunks.push({ index: chunk.chunkIndex, content });
      }
      const playlist = assembleRenditionPlaylist({
        chunks: assembledChunks,
        complete: true,
        encrypted: this.encryptionEnabled,
      });
      await this.storage.driver.putStream(playlistKey, Readable_from(playlist), {
        contentType: 'application/vnd.apple.mpegurl',
      });
    }

    await this.db.withContext(data.institutionId, undefined, async (tx) => {
      await tx
        .update(mediaRenditions)
        .set({
          status: 'ready',
          playlistKey,
          errorMessage: null,
          readyAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(mediaRenditions.id, renditionRow.id));
      const readyRows = await tx
        .select()
        .from(mediaRenditions)
        .where(and(eq(mediaRenditions.lessonId, data.lessonId), eq(mediaRenditions.status, 'ready')));
      const master = buildMasterPlaylist(
        ALL_RENDITIONS.filter((name) => readyRows.some((row) => row.name === name)).map((name) => {
          const row = readyRows.find((entry) => entry.name === name)!;
          return {
            name: row.name,
            bandwidth: row.bandwidth,
            width: row.width,
            height: row.height,
          };
        }),
      );
      const masterKey = lessonMasterKey(data.institutionId, data.lessonId);
      await this.storage.driver.putStream(masterKey, Readable_from(master), {
        contentType: 'application/vnd.apple.mpegurl',
      });
      await tx
        .update(lessons)
        .set({ hlsMasterKey: masterKey, updatedAt: new Date() })
        .where(eq(lessons.id, data.lessonId));

      const orderedNames = ALL_RENDITIONS.filter((name) => renditionRows.some((row) => row.name === name));
      const progressiveName =
        orderedNames.includes('360p') ? '360p' : (orderedNames[0] as RenditionName | undefined);
      await tx.execute(sql`select id from lessons where id = ${data.lessonId} for update`);
      const [current] = await tx.select().from(lessons).where(eq(lessons.id, data.lessonId)).limit(1);
      if (current && !current.discardedAt && current.status === 'processing' && progressiveName === renditionName) {
        await tx
          .update(lessons)
          .set({
            status: 'playable',
            processingStage: 'playable',
            processingPercent: Math.max(current.processingPercent, 80),
            playableAt: current.playableAt ?? new Date(),
            updatedAt: new Date(),
          })
          .where(eq(lessons.id, data.lessonId));
      }
    });
    await this.refreshLessonProgress(data.institutionId, data.lessonId, 'assembling');
    const updated = await this.loadLessonOrThrow(data.institutionId, data.lessonId);
    if (updated.status === 'playable' || updated.status === 'processing') {
      const isProgressive =
        renditionName === '360p' || !renditionRows.some((row) => row.name === '360p');
      if (updated.status === 'playable' && isProgressive) {
        await this.publish(data.institutionId, data.lessonId, 'playable', 80, true);
      }
    }
    onProgress(100);
  }

  // --- Poster / sprite / audio ------------------------------------------------

  async processPoster(data: PosterJobData, onProgress: (percent: number) => void): Promise<void> {
    const lesson = await this.loadLessonOrThrow(data.institutionId, data.lessonId);
    if (lesson.discardedAt || lesson.deletedAt || lesson.status === 'infected') return;
    const key = posterKey(data.institutionId, data.lessonId);
    if (lesson.thumbnailKey && (await this.storage.driver.exists(key))) {
      onProgress(100);
      return;
    }
    const { asset, blob } = await this.loadAssetWithBlob(data.institutionId, data.assetId);
    const sourcePath = await this.materializeSource(blob.id, blob.storageKey, asset.mimeType);
    const workdir = await mkdtemp(path.join(os.tmpdir(), 'learnloop-poster-'));
    try {
      const output = path.join(workdir, 'poster.jpg');
      const duration = lesson.durationSeconds ?? asset.durationSeconds ?? 1;
      const seek = Math.min(Math.max(0.2, duration * 0.1), Math.max(0, duration - 0.2));
      await this.runner.run({
        args: [
          '-y',
          '-hide_banner',
          '-loglevel',
          'error',
          '-ss',
          seek.toFixed(3),
          '-i',
          sourcePath,
          '-frames:v',
          '1',
          '-vf',
          'scale=640:-2:flags=bicubic',
          '-q:v',
          '4',
          output,
        ],
        timeoutMs: this.ioTimeoutMs,
      });
      await this.storage.driver.putStream(key, createReadStream(output), { contentType: 'image/jpeg' });
      await this.db.withContext(data.institutionId, undefined, (tx) =>
        tx
          .update(lessons)
          .set({ thumbnailKey: key, updatedAt: new Date() })
          .where(eq(lessons.id, data.lessonId)),
      );
      await this.refreshLessonProgress(data.institutionId, data.lessonId, 'artifacts');
      onProgress(100);
    } finally {
      await rm(workdir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async processSprite(data: SpriteJobData, onProgress: (percent: number) => void): Promise<void> {
    const lesson = await this.loadLessonOrThrow(data.institutionId, data.lessonId);
    if (lesson.discardedAt || lesson.deletedAt || lesson.status === 'infected') return;
    const key = spriteKey(data.institutionId, data.lessonId);
    if (lesson.spriteKey && lesson.spriteMeta && (await this.storage.driver.exists(key))) {
      onProgress(100);
      return;
    }
    const { asset, blob } = await this.loadAssetWithBlob(data.institutionId, data.assetId);
    const sourcePath = await this.materializeSource(blob.id, blob.storageKey, asset.mimeType);
    const duration = Math.max(1, lesson.durationSeconds ?? asset.durationSeconds ?? 1);
    const width = asset.width ?? 1280;
    const height = asset.height ?? 720;
    const wished = Math.min(
      this.maxSpriteFrames,
      Math.max(4, Math.round(Math.sqrt(Math.max(4, duration)) * 3)),
    );
    let columns = Math.max(1, Math.ceil(Math.sqrt(wished)));
    let rows = Math.max(1, Math.ceil(wished / columns));
    const cells = columns * rows;
    if (cells > this.maxSpriteFrames) {
      columns = Math.max(1, Math.floor(Math.sqrt(this.maxSpriteFrames)));
      rows = Math.max(1, Math.floor(this.maxSpriteFrames / columns));
    }
    const finalColumns = columns;
    const finalRows = rows;
    const frameCount = finalColumns * finalRows;
    const intervalSeconds = duration / frameCount;
    const tileWidth = 160;
    const tileHeight = Math.max(2, Math.round((tileWidth * height) / width / 2) * 2);
    const workdir = await mkdtemp(path.join(os.tmpdir(), 'learnloop-sprite-'));
    try {
      const output = path.join(workdir, 'sprite.jpg');
      await this.runner.run({
        args: [
          '-y',
          '-hide_banner',
          '-loglevel',
          'error',
          '-i',
          sourcePath,
          '-vf',
          `fps=${(frameCount / duration).toFixed(6)},scale=${tileWidth}:${tileHeight}:flags=bicubic,tile=${finalColumns}x${finalRows}`,
          '-frames:v',
          '1',
          '-q:v',
          '5',
          output,
        ],
        timeoutMs: this.ioTimeoutMs,
      });
      const meta: SpriteMetadata = {
        intervalSeconds,
        columns: finalColumns,
        rows: finalRows,
        tileWidth,
        tileHeight,
        frameCount,
        durationSeconds: duration,
      };
      await this.storage.driver.putStream(key, createReadStream(output), { contentType: 'image/jpeg' });
      await this.db.withContext(data.institutionId, undefined, (tx) =>
        tx
          .update(lessons)
          .set({ spriteKey: key, spriteMeta: meta, updatedAt: new Date() })
          .where(eq(lessons.id, data.lessonId)),
      );
      await this.refreshLessonProgress(data.institutionId, data.lessonId, 'artifacts');
      onProgress(100);
    } finally {
      await rm(workdir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async processExtractAudio(
    data: ExtractAudioJobData,
    onProgress: (percent: number) => void,
  ): Promise<void> {
    const lesson = await this.loadLessonOrThrow(data.institutionId, data.lessonId);
    if (lesson.discardedAt || lesson.deletedAt || lesson.status === 'infected') return;
    const { asset, blob } = await this.loadAssetWithBlob(data.institutionId, data.assetId);
    if (!asset.audioCodec) {
      onProgress(100);
      return;
    }
    const key = extractedAudioKey(data.institutionId, data.lessonId);
    if (await this.storage.driver.exists(key)) {
      onProgress(100);
      return;
    }
    const sourcePath = await this.materializeSource(blob.id, blob.storageKey, asset.mimeType);
    const workdir = await mkdtemp(path.join(os.tmpdir(), 'learnloop-audio-'));
    try {
      const output = path.join(workdir, 'source.wav');
      await this.runner.run({
        args: [
          '-y',
          '-hide_banner',
          '-loglevel',
          'error',
          '-nostdin',
          '-i',
          sourcePath,
          '-vn',
          '-ac',
          '1',
          '-ar',
          '16000',
          '-c:a',
          'pcm_s16le',
          output,
          '-progress',
          'pipe:1',
        ],
        timeoutMs: this.transcodeTimeoutMs,
        durationMs: Math.round((lesson.durationSeconds ?? asset.durationSeconds ?? 0) * 1000) || undefined,
        onProgress,
      });
      await this.storage.driver.putStream(key, createReadStream(output), {
        contentType: 'audio/wav',
      });
      onProgress(100);
    } finally {
      await rm(workdir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  // --- Transcription ----------------------------------------------------------

  async processTranscribe(data: TranscribeJobData, onProgress: (percent: number) => void): Promise<void> {
    const lesson = await this.loadLessonOrThrow(data.institutionId, data.lessonId);
    if (lesson.discardedAt || lesson.deletedAt || lesson.status === 'infected') return;
    const language = this.whisperLanguage || 'en';
    const vttKey = captionsKey(data.institutionId, data.lessonId, language);
    const { asset } = await this.loadAssetWithBlob(data.institutionId, data.assetId);

    const existing = await this.db.withContext(data.institutionId, undefined, (tx) =>
      tx
        .select()
        .from(transcripts)
        .where(and(eq(transcripts.lessonId, data.lessonId), eq(transcripts.language, language)))
        .limit(1),
    );
    if (existing[0]?.status === 'ready' && (await this.storage.driver.exists(vttKey))) {
      onProgress(100);
      return;
    }

    await this.db.withContext(data.institutionId, undefined, async (tx) => {
      await tx
        .insert(transcripts)
        .values({
          institutionId: data.institutionId,
          lessonId: data.lessonId,
          language,
          status: 'processing',
          provider: 'whisper',
          model: this.whisperModel,
          errorMessage: null,
        })
        .onConflictDoUpdate({
          target: [transcripts.lessonId, transcripts.language],
          set: {
            status: 'processing',
            provider: 'whisper',
            model: this.whisperModel,
            errorMessage: null,
            updatedAt: new Date(),
          },
        });
    });
    await this.publish(data.institutionId, data.lessonId, 'transcribing', 88, false);
    onProgress(5);

    let provider = 'whisper';
    let model = this.whisperModel;
    let segments: TranscriptSegmentInput[];
    const audioKey = extractedAudioKey(data.institutionId, data.lessonId);
    const hasAudio = Boolean(asset.audioCodec);

    if (!hasAudio) {
      segments = [];
    } else {
      if (!(await this.storage.driver.exists(audioKey))) {
        throw new RetryableVideoError('transcription_failed', 'Extracted audio artifact is missing');
      }
      const workdir = await mkdtemp(path.join(os.tmpdir(), 'learnloop-transcribe-'));
      const audioPath = path.join(workdir, 'source.wav');
      try {
        await streamToFile(await this.storage.driver.getStream(audioKey), audioPath);
        try {
          const form = new FormData();
          const { openAsBlob } = await import('node:fs');
          const blob = await openAsBlob(audioPath, { type: 'audio/wav' });
          form.append('audio_file', blob, 'source.wav');
          const url = `${this.whisperUrl}/asr?output=vtt&task=transcribe&language=${encodeURIComponent(language)}&encode=true`;
          const response = await fetch(url, {
            method: 'POST',
            body: form,
            signal: AbortSignal.timeout(this.whisperTimeoutMs),
          });
          if (!response.ok) {
            throw new Error(`Whisper returned HTTP ${response.status}`);
          }
          const vttRaw = await response.text();
          const parsed = parseVtt(vttRaw);
          if (parsed.length === 0) {
            throw new Error('Whisper returned no caption cues');
          }
          segments = parsed;
        } catch (error) {
          if (this.isProduction) {
            throw new RetryableVideoError(
              'transcription_failed',
              `Whisper transcription failed: ${errorMessageOf(error)}`,
            );
          }
          provider = 'dev-fallback';
          const duration = Math.max(1, lesson.durationSeconds ?? asset.durationSeconds ?? 1);
          const step = Math.max(5, Math.min(15, duration / 4 || 5));
          segments = [];
          let index = 0;
          for (let start = 0; start < duration; start += step) {
            const end = Math.min(duration, start + step);
            segments.push({
              start,
              end,
              text: `Lesson audio transcript segment ${index + 1} (local development fallback; Whisper ASR was unreachable).`,
            });
            index += 1;
          }
          if (segments.length === 0) {
            segments = [{ start: 0, end: Math.min(duration, 1), text: 'Local development fallback transcript.' }];
          }
        }
        const vtt = buildVtt(segments);
        await this.storage.driver.putStream(vttKey, Readable_from(vtt), {
          contentType: 'text/vtt',
        });
        await this.db.withContext(data.institutionId, undefined, async (tx) => {
          const storedSegments: TranscriptSegment[] = segments.map((segment) => ({
            start: segment.start,
            end: segment.end,
            text: segment.text,
          }));
          await tx
            .update(transcripts)
            .set({
              status: 'ready',
              provider,
              model,
              vttKey,
              text: storedSegments.map((segment) => segment.text).join(' '),
              segments: storedSegments,
              errorMessage: null,
              updatedAt: new Date(),
            })
            .where(
              and(eq(transcripts.lessonId, data.lessonId), eq(transcripts.language, language)),
            );
        });
        await this.storage.driver.delete(audioKey).catch(() => undefined);
        await this.refreshLessonProgress(data.institutionId, data.lessonId, 'transcribing');
        onProgress(100);
      } finally {
        await rm(workdir, { recursive: true, force: true }).catch(() => undefined);
      }
      return;
    }

    const vtt = buildVtt(segments);
    await this.storage.driver.putStream(vttKey, Readable_from(vtt), {
      contentType: 'text/vtt',
    });
    await this.db.withContext(data.institutionId, undefined, async (tx) => {
      await tx
        .update(transcripts)
        .set({
          status: 'ready',
          provider: 'none',
          model,
          vttKey,
          text: '',
          segments: [],
          errorMessage: null,
          updatedAt: new Date(),
        })
        .where(and(eq(transcripts.lessonId, data.lessonId), eq(transcripts.language, language)));
    });
    await this.refreshLessonProgress(data.institutionId, data.lessonId, 'transcribing');
    onProgress(100);
  }

  // --- Root finalize ----------------------------------------------------------

  async processFinalizeLesson(
    data: FinalizeLessonJobData,
    onProgress: (percent: number) => void,
  ): Promise<void> {
    const lesson = await this.loadLessonOrThrow(data.institutionId, data.lessonId);
    if (lesson.discardedAt || lesson.deletedAt || lesson.status === 'infected') return;
    if (lesson.status === 'ready') {
      onProgress(100);
      return;
    }
    await this.db.withContext(data.institutionId, undefined, async (tx) => {
      await tx.execute(sql`select id from lessons where id = ${data.lessonId} for update`);
      const [current] = await tx.select().from(lessons).where(eq(lessons.id, data.lessonId)).limit(1);
      if (!current || current.discardedAt || current.deletedAt || current.status === 'ready') return;
      await tx
        .update(lessons)
        .set({
          status: 'ready',
          processingStage: 'ready',
          processingPercent: 100,
          errorCode: null,
          errorMessage: null,
          readyAt: new Date(),
          playableAt: current.playableAt ?? new Date(),
          updatedAt: new Date(),
        })
        .where(eq(lessons.id, data.lessonId));
      await this.audit.record(
        {
          institutionId: data.institutionId,
          actorUserId: current.createdByUserId,
          action: 'video.lesson_ready',
          entityType: 'lesson',
          entityId: data.lessonId,
          metadata: {
            durationSeconds: current.durationSeconds,
            hlsMasterKey: current.hlsMasterKey,
          },
        },
        tx,
      );
    });
    await this.publish(data.institutionId, data.lessonId, 'ready', 100, true);
    const { blob } = await this.loadAssetWithBlob(data.institutionId, data.assetId);
    const cache = mediaCachePath(blob.id);
    await rm(path.dirname(cache), { recursive: true, force: true }).catch(() => undefined);
    onProgress(100);
  }

  // --- Failure handling / admin retry & discard -------------------------------

  async handleJobFailure(
    jobName: string,
    data: VideoJobBase & { rendition?: RenditionName; chunkIndex?: number },
    error: unknown,
    finalAttempt: boolean,
  ): Promise<void> {
    const permanent = isPermanentVideoError(error);
    if (!permanent && !finalAttempt) return;
    const code = errorCodeOf(error, jobName === VIDEO_JOB_NAMES.transcribe ? 'transcription_failed' : 'unknown');
    const message = errorMessageOf(error);
    try {
      await this.db.withContext(data.institutionId, undefined, async (tx) => {
        if (jobName === VIDEO_JOB_NAMES.transcodeChunk && data.rendition && data.chunkIndex !== undefined) {
          await tx
            .update(transcodeChunks)
            .set({
              status: 'failed',
              errorCode: code,
              errorMessage: message,
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(transcodeChunks.lessonId, data.lessonId),
                eq(transcodeChunks.rendition, data.rendition),
                eq(transcodeChunks.chunkIndex, data.chunkIndex),
              ),
            );
        } else if (jobName === VIDEO_JOB_NAMES.finalizeRendition && data.rendition) {
          await tx
            .update(mediaRenditions)
            .set({ status: 'failed', errorMessage: message, updatedAt: new Date() })
            .where(
              and(
                eq(mediaRenditions.lessonId, data.lessonId),
                eq(mediaRenditions.name, data.rendition),
              ),
            );
        } else if (jobName === VIDEO_JOB_NAMES.transcribe) {
          await tx
            .update(transcripts)
            .set({ status: 'failed', errorMessage: message, updatedAt: new Date() })
            .where(eq(transcripts.lessonId, data.lessonId));
        }
        await tx.execute(sql`select id from lessons where id = ${data.lessonId} for update`);
        const [current] = await tx.select().from(lessons).where(eq(lessons.id, data.lessonId)).limit(1);
        if (!current || current.discardedAt || current.status === 'failed' || current.status === 'infected') {
          return;
        }
        await tx
          .update(lessons)
          .set({
            status: 'failed',
            processingStage: 'failed',
            errorCode: code,
            errorMessage: message,
            failedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(lessons.id, data.lessonId));
        await this.audit.record(
          {
            institutionId: data.institutionId,
            actorUserId: null,
            action: 'video.lesson_failed',
            entityType: 'lesson',
            entityId: data.lessonId,
            metadata: { jobName, code, message, permanent, finalAttempt },
          },
          tx,
        );
      });
      await this.publish(data.institutionId, data.lessonId, 'failed', 100, true);
    } catch (auditError) {
      this.logger.error(
        `Could not persist lesson failure for ${data.lessonId}: ${
          auditError instanceof Error ? auditError.message : String(auditError)
        }`,
      );
    }
  }

  async retryLesson(institutionId: string, actorUserId: string, lessonId: string): Promise<void> {
    const lesson = await this.db.withContext(institutionId, undefined, async (tx) => {
      const [row] = await tx.select().from(lessons).where(eq(lessons.id, lessonId)).limit(1);
      return row;
    });
    if (!lesson || lesson.discardedAt || lesson.deletedAt) throw new NotFoundException('Lesson not found');
    if (!['failed', 'processing', 'playable'].includes(lesson.status)) {
      throw new ConflictException({
        title: 'Conflict',
        detail: `Lesson in status ${lesson.status} cannot be retried.`,
        code: 'lesson_not_retryable',
      });
    }
    const [assetRow] = await this.db.withContext(institutionId, undefined, (tx) =>
      tx.select().from(mediaAssets).where(eq(mediaAssets.id, lesson.assetId)).limit(1),
    );
    if (!assetRow?.blobId) {
      throw new UnprocessableEntityException({
        title: 'Unprocessable Entity',
        detail: 'Lesson has no clean source blob to reprocess.',
        code: 'lesson_missing_source',
      });
    }
    await this.queues.removeLessonJobs(lessonId);
    await this.db.withContext(institutionId, undefined, async (tx) => {
      await tx.execute(sql`select id from lessons where id = ${lessonId} for update`);
      await tx
        .update(lessons)
        .set({
          status: 'processing',
          processingStage: 'queued',
          processingPercent: 0,
          errorCode: null,
          errorMessage: null,
          failedAt: null,
          updatedAt: new Date(),
        })
        .where(eq(lessons.id, lessonId));
      await tx
        .update(transcodeChunks)
        .set({
          status: 'pending',
          progress: 0,
          errorCode: null,
          errorMessage: null,
          updatedAt: new Date(),
        })
        .where(
          and(eq(transcodeChunks.lessonId, lessonId), inArray(transcodeChunks.status, ['failed', 'processing'])),
        );
      await tx
        .update(mediaRenditions)
        .set({ status: 'pending', errorMessage: null, readyAt: null, updatedAt: new Date() })
        .where(
          and(eq(mediaRenditions.lessonId, lessonId), inArray(mediaRenditions.status, ['failed', 'processing', 'ready'])),
        );
      await tx
        .update(transcripts)
        .set({ status: 'pending', errorMessage: null, updatedAt: new Date() })
        .where(and(eq(transcripts.lessonId, lessonId), eq(transcripts.status, 'failed')));
      await tx
        .update(mediaAssets)
        .set({ status: 'pending', updatedAt: new Date() })
        .where(eq(mediaAssets.id, lesson.assetId));
      await this.audit.record(
        {
          institutionId,
          actorUserId,
          action: 'video.lesson_retry_requested',
          entityType: 'lesson',
          entityId: lessonId,
          metadata: { previousStatus: lesson.status, errorCode: lesson.errorCode },
        },
        tx,
      );
    });
    const planRows = await this.db.withContext(institutionId, undefined, (tx) =>
      tx
        .select({ plan: institutions.plan })
        .from(institutions)
        .where(eq(institutions.id, institutionId))
        .limit(1),
    );
    await this.queues.enqueueProbe(
      { institutionId, lessonId, assetId: lesson.assetId },
      planPriorityValue(planRows[0]?.plan),
    );
    await this.publish(institutionId, lessonId, 'queued', 0, true);
  }

  async discardLesson(institutionId: string, actorUserId: string, lessonId: string): Promise<void> {
    const lesson = await this.db.withContext(institutionId, undefined, async (tx) => {
      const [row] = await tx.select().from(lessons).where(eq(lessons.id, lessonId)).limit(1);
      return row;
    });
    if (!lesson) throw new NotFoundException('Lesson not found');
    if (lesson.discardedAt) return;
    await this.queues.removeLessonJobs(lessonId);
    const keysToDelete = [
      lessonMasterKey(institutionId, lessonId),
      posterKey(institutionId, lessonId),
      spriteKey(institutionId, lessonId),
      captionsKey(institutionId, lessonId, this.whisperLanguage || 'en'),
      extractedAudioKey(institutionId, lessonId),
      ...ALL_RENDITIONS.map((rendition) => renditionPlaylistKey(institutionId, lessonId, rendition)),
    ];
    await this.db.withContext(institutionId, undefined, async (tx) => {
      await tx.execute(sql`select id from lessons where id = ${lessonId} for update`);
      const [current] = await tx.select().from(lessons).where(eq(lessons.id, lessonId)).limit(1);
      if (!current || current.discardedAt) return;
      if (current.blobId) {
        await tx
          .update(storageBlobs)
          .set({
            refCount: sql`greatest(${storageBlobs.refCount} - 1, 0)`,
            orphanedAt: sql`case when ${storageBlobs.refCount} - 1 <= 0 then now() else ${storageBlobs.orphanedAt} end`,
          })
          .where(eq(storageBlobs.id, current.blobId));
      }
      await tx
        .update(lessons)
        .set({
          status: 'failed',
          processingStage: 'discarded',
          processingPercent: 100,
          errorCode: 'discarded',
          errorMessage: 'Discarded by an administrator.',
          failedAt: current.failedAt ?? new Date(),
          discardedAt: new Date(),
          deletedAt: current.deletedAt ?? new Date(),
          blobId: null,
          updatedAt: new Date(),
        })
        .where(eq(lessons.id, lessonId));
      await this.audit.record(
        {
          institutionId,
          actorUserId,
          action: 'video.lesson_discarded',
          entityType: 'lesson',
          entityId: lessonId,
          metadata: { previousStatus: current.status, errorCode: current.errorCode },
        },
        tx,
      );
    });
    for (const key of keysToDelete) {
      await this.storage.driver.delete(key).catch(() => undefined);
    }
    if (lesson.assetId) {
      const assetRows = await this.db.withContext(institutionId, undefined, (tx) =>
        tx
          .select({ blobId: mediaAssets.blobId })
          .from(mediaAssets)
          .where(eq(mediaAssets.id, lesson.assetId))
          .limit(1),
      );
      const blobId = assetRows[0]?.blobId;
      if (blobId) {
        await rm(path.dirname(mediaCachePath(blobId)), { recursive: true, force: true }).catch(() => undefined);
      }
    }
    await this.publish(institutionId, lessonId, 'discarded', 100, true);
  }

  listIssues(institutionId: string, subject?: PolicySubject) {
    return this.db.withContext(institutionId, subject?.userId, async (tx) => {
      const scoped = Boolean(subject && subject.scopes['content:upload'] !== 'all');
      const conditions = [
        eq(lessons.institutionId, institutionId),
        isNull(lessons.discardedAt),
        sql`(
          ${lessons.status} = 'failed'
          or exists (select 1 from transcode_chunks c where c.lesson_id = ${lessons.id} and c.status = 'failed')
          or exists (select 1 from media_renditions r where r.lesson_id = ${lessons.id} and r.status = 'failed')
          or exists (select 1 from transcripts t where t.lesson_id = ${lessons.id} and t.status = 'failed')
        )`,
      ];
      if (scoped && subject) conditions.push(visibleSectionsWhere(subject));
      const rows = await tx
        .select({
          lesson: lessons,
          asset: mediaAssets,
        })
        .from(lessons)
        .innerJoin(mediaAssets, eq(mediaAssets.id, lessons.assetId))
        .innerJoin(sections, eq(sections.id, lessons.sectionId))
        .where(and(...conditions))
        .orderBy(sql`${lessons.updatedAt} desc`)
        .limit(100);
      const issues = [];
      for (const row of rows) {
        const chunks = await tx
          .select({ status: transcodeChunks.status })
          .from(transcodeChunks)
          .where(eq(transcodeChunks.lessonId, row.lesson.id));
        const failedChunks = chunks.filter((chunk) => chunk.status === 'failed').length;
        const readyChunks = chunks.filter((chunk) => chunk.status === 'ready').length;
        const failedRenditions = await tx
          .select({ name: mediaRenditions.name })
          .from(mediaRenditions)
          .where(and(eq(mediaRenditions.lessonId, row.lesson.id), eq(mediaRenditions.status, 'failed')));
        const transcript = await tx
          .select({ status: transcripts.status, errorMessage: transcripts.errorMessage })
          .from(transcripts)
          .where(eq(transcripts.lessonId, row.lesson.id))
          .limit(1);
        issues.push({
          id: row.lesson.id,
          sectionId: row.lesson.sectionId,
          title: row.lesson.title,
          status: row.lesson.status,
          processingStage: row.lesson.processingStage,
          processingPercent: row.lesson.processingPercent,
          errorCode: row.lesson.errorCode,
          errorMessage: row.lesson.errorMessage,
          durationSeconds: row.lesson.durationSeconds,
          originalFilename: row.asset.originalFilename,
          sizeBytes: row.asset.sizeBytes,
          failedAt: row.lesson.failedAt,
          updatedAt: row.lesson.updatedAt,
          chunks: { total: chunks.length, ready: readyChunks, failed: failedChunks },
          failedRenditions: failedRenditions.map((entry) => entry.name),
          transcriptStatus: transcript[0]?.status ?? null,
          transcriptError: transcript[0]?.errorMessage ?? null,
          retryable: Boolean(row.asset.blobId),
        });
      }
      return { issues };
    });
  }

  // --- Helpers ---------------------------------------------------------------

  private async publish(
    institutionId: string,
    lessonId: string,
    stage: string,
    percent: number,
    force = false,
  ): Promise<void> {
    await this.progress.publish({ institutionId, lessonId, stage, percent, force });
  }

  private async loadLessonOrThrow(institutionId: string, lessonId: string) {
    const rows = await this.db.withContext(institutionId, undefined, (tx) =>
      tx.select().from(lessons).where(eq(lessons.id, lessonId)).limit(1),
    );
    const row = rows[0];
    if (!row) throw new PermanentVideoError('invalid_media', `Lesson ${lessonId} not found`);
    return row;
  }

  private async loadAssetWithBlob(institutionId: string, assetId: string) {
    const rows = await this.db.withContext(institutionId, undefined, async (tx) => {
      const [asset] = await tx.select().from(mediaAssets).where(eq(mediaAssets.id, assetId)).limit(1);
      if (!asset || !asset.blobId) return null;
      const [blob] = await tx.select().from(storageBlobs).where(eq(storageBlobs.id, asset.blobId)).limit(1);
      if (!blob) return null;
      return { asset, blob };
    });
    if (!rows) {
      throw new PermanentVideoError('storage_error', `Source blob for asset ${assetId} is missing`);
    }
    return rows;
  }

  private async materializeSource(blobId: string, storageKey: string, mimeType: string | null): Promise<string> {
    const cache = mediaCachePath(blobId);
    const dir = path.dirname(cache);
    await mkdir(dir, { recursive: true });
    const ext =
      mimeType === 'video/quicktime' ? '.mov' : mimeType === 'video/x-matroska' ? '.mkv' : '.mp4';
    const target = `${cache}${ext}`;
    const existing = await stat(target).catch(() => null);
    if (existing && existing.isFile() && existing.size > 0) return target;
    const temp = `${target}.${randomUUID()}.tmp`;
    try {
      try {
        await streamToFile(await this.storage.driver.getStream(storageKey), temp);
      } catch (error) {
        throw new RetryableVideoError(
          'storage_error',
          `Could not download source blob: ${errorMessageOf(error)}`,
        );
      }
      const { rename } = await import('node:fs/promises');
      await rename(temp, target).catch(async () => {
        // Another worker may have materialized the same blob concurrently.
        const exists = await stat(target).catch(() => null);
        if (!exists || exists.size === 0) throw new Error('Source cache rename failed');
      });
      return target;
    } finally {
      await rm(temp, { force: true }).catch(() => undefined);
    }
  }

  private async cleanupTempPrefix(prefix: string): Promise<void> {
    // Local driver cleanup is best-effort; temp keys live under the tmp/media
    // prefix and are never referenced by committed rows. S3 deployments rely on
    // the bucket lifecycle rule for `tmp/` (documented in ADR-0011).
    void prefix;
  }

  private async updateAsset(
    institutionId: string,
    assetId: string,
    patch: Partial<typeof mediaAssets.$inferInsert>,
  ): Promise<void> {
    await this.db.withContext(institutionId, undefined, (tx) =>
      tx
        .update(mediaAssets)
        .set({ ...patch, updatedAt: new Date() })
        .where(eq(mediaAssets.id, assetId)),
    );
  }

  private async updateChunkProgress(
    institutionId: string,
    chunkId: string,
    lessonId: string,
    percent: number,
  ): Promise<void> {
    try {
      await this.db.withContext(institutionId, undefined, (tx) =>
        tx
          .update(transcodeChunks)
          .set({ progress: percent, updatedAt: new Date() })
          .where(eq(transcodeChunks.id, chunkId)),
      );
      await this.refreshLessonProgress(institutionId, lessonId, 'transcoding');
    } catch (error) {
      this.logger.debug(
        `Chunk progress update failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async refreshLessonProgress(institutionId: string, lessonId: string, stage: string): Promise<void> {
    try {
      const computed = await this.db.withContext(institutionId, undefined, async (tx) => {
        const [lesson] = await tx.select().from(lessons).where(eq(lessons.id, lessonId)).limit(1);
        if (!lesson) return null;
        if (!PROGRESSABLE_STATUSES.includes(lesson.status)) return null;
        const chunks = await tx
          .select({ status: transcodeChunks.status, progress: transcodeChunks.progress })
          .from(transcodeChunks)
          .where(eq(transcodeChunks.lessonId, lessonId));
        const renditions = await tx
          .select({ status: mediaRenditions.status })
          .from(mediaRenditions)
          .where(eq(mediaRenditions.lessonId, lessonId));
        const transcriptRows = await tx
          .select({ status: transcripts.status })
          .from(transcripts)
          .where(eq(transcripts.lessonId, lessonId))
          .limit(1);
        const totalChunks = chunks.length;
        const chunkValue =
          totalChunks > 0
            ? chunks.reduce(
                (sum, chunk) =>
                  sum + (chunk.status === 'ready' ? 100 : chunk.status === 'processing' ? chunk.progress : 0),
                0,
              ) / totalChunks
            : 0;
        const renditionValue =
          renditions.length > 0
            ? (renditions.filter((rendition) => rendition.status === 'ready').length / renditions.length) * 100
            : 0;
        const transcriptValue = transcriptRows[0]?.status === 'ready' ? 100 : 0;
        const percent = Math.min(
          99,
          Math.max(
            5,
            Math.round(
              5 +
                (chunkValue / 100) * 68 +
                (renditionValue / 100) * 12 +
                (lesson.thumbnailKey ? 4 : 0) +
                (lesson.spriteKey ? 4 : 0) +
                (transcriptValue / 100) * 6,
            ),
          ),
        );
        let derivedStage = stage;
        if (lesson.status === 'playable') derivedStage = stage === 'assembling' ? 'playable' : stage;
        await tx
          .update(lessons)
          .set({
            processingStage: derivedStage,
            processingPercent: Math.max(lesson.processingPercent, percent),
            updatedAt: new Date(),
          })
          .where(eq(lessons.id, lessonId));
        return { percent, stage: derivedStage };
      });
      if (computed) {
        await this.progress.publish({
          institutionId,
          lessonId,
          stage: computed.stage,
          percent: computed.percent,
        });
      }
    } catch (error) {
      this.logger.debug(
        `Lesson progress refresh failed for ${lessonId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}

// Local helper to avoid importing node:stream Readable at module scope conflicts.
import { Readable as NodeReadable } from 'node:stream';
function Readable_from(text: string): NodeReadable {
  return NodeReadable.from([Buffer.from(text, 'utf8')]);
}

function planPriorityValue(plan: string | null | undefined): number {
  switch (plan) {
    case 'enterprise':
      return 1;
    case 'growth':
      return 5;
    default:
      return 10;
  }
}


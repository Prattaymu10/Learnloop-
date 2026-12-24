import {
  bigint,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { sections } from './academic.js';
import { storageBlobs, uploadSessions, uploads } from './materials.js';
import { institutions, users } from './tenancy.js';

/**
 * Video lessons and processing pipeline state (Phase 3, Modules 2 & 3).
 *
 * Lifecycle (FR-3.12):
 *   uploading -> quarantined -> processing -> playable -> ready | failed | infected
 *
 *  - `media_assets`: the clean source video blob and ffprobe metadata
 *  - `lessons`: section-scoped video lesson + processing state/progress/artifacts
 *  - `media_renditions`: one HLS rendition ladder rung (240p/360p/720p/1080p)
 *  - `transcode_chunks`: GOP-aligned ~2 minute chunks per rendition (idempotent jobs)
 *  - `transcripts`: Whisper VTT captions, text and timed segments (Phase 5 input)
 */

export type MediaAssetStatus = 'pending' | 'probed' | 'ready' | 'failed';
export type LessonStatus =
  | 'uploading'
  | 'quarantined'
  | 'processing'
  | 'playable'
  | 'ready'
  | 'failed'
  | 'infected';
export type RenditionName = '240p' | '360p' | '720p' | '1080p';
export type RenditionStatus = 'pending' | 'processing' | 'ready' | 'failed';
export type TranscodeChunkStatus = 'pending' | 'processing' | 'ready' | 'failed';
export type TranscriptStatus = 'pending' | 'processing' | 'ready' | 'failed';

export interface SpriteMetadata {
  intervalSeconds: number;
  columns: number;
  rows: number;
  tileWidth: number;
  tileHeight: number;
  frameCount: number;
  durationSeconds: number;
}

export interface TranscriptSegment {
  start: number;
  end: number;
  text: string;
}

export const mediaAssets = pgTable(
  'media_assets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    institutionId: uuid('institution_id')
      .notNull()
      .references(() => institutions.id, { onDelete: 'cascade' }),
    uploadId: uuid('upload_id').references(() => uploads.id, { onDelete: 'set null' }),
    blobId: uuid('blob_id').references(() => storageBlobs.id, { onDelete: 'set null' }),
    /** Filled from the completed upload when it has been scanned clean. */
    sha256: text('sha256'),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
    originalFilename: text('original_filename').notNull(),
    mimeType: text('mime_type'),
    status: text('status').$type<MediaAssetStatus>().notNull().default('pending'),
    durationSeconds: doublePrecision('duration_seconds'),
    width: integer('width'),
    height: integer('height'),
    videoCodec: text('video_codec'),
    audioCodec: text('audio_codec'),
    frameRate: doublePrecision('frame_rate'),
    probe: jsonb('probe').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    uniqueIndex('media_assets_upload_uq').on(t.uploadId),
    index('media_assets_institution_status_idx').on(t.institutionId, t.status),
    index('media_assets_blob_idx').on(t.blobId),
  ],
);

export const lessons = pgTable(
  'lessons',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    institutionId: uuid('institution_id')
      .notNull()
      .references(() => institutions.id, { onDelete: 'cascade' }),
    sectionId: uuid('section_id')
      .notNull()
      .references(() => sections.id, { onDelete: 'cascade' }),
    assetId: uuid('asset_id')
      .notNull()
      .references(() => mediaAssets.id, { onDelete: 'cascade' }),
    /** Upload session opened at lesson creation (used before the upload exists). */
    uploadSessionId: uuid('upload_session_id').references(() => uploadSessions.id, {
      onDelete: 'set null',
    }),
    uploadId: uuid('upload_id').references(() => uploads.id, { onDelete: 'set null' }),
    /** Source blob reference; the lesson holds one ref-count until discard (FR-2.12). */
    blobId: uuid('blob_id').references(() => storageBlobs.id, { onDelete: 'set null' }),
    createdByUserId: uuid('created_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    title: text('title').notNull(),
    description: text('description'),
    status: text('status').$type<LessonStatus>().notNull().default('uploading'),
    processingStage: text('processing_stage').notNull().default('queued'),
    processingPercent: integer('processing_percent').notNull().default(0),
    errorCode: text('error_code'),
    errorMessage: text('error_message'),
    durationSeconds: doublePrecision('duration_seconds'),
    thumbnailKey: text('thumbnail_key'),
    spriteKey: text('sprite_key'),
    spriteMeta: jsonb('sprite_meta').$type<SpriteMetadata>(),
    hlsMasterKey: text('hls_master_key'),
    playableAt: timestamp('playable_at', { withTimezone: true }),
    readyAt: timestamp('ready_at', { withTimezone: true }),
    failedAt: timestamp('failed_at', { withTimezone: true }),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    discardedAt: timestamp('discarded_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    uniqueIndex('lessons_upload_session_uq').on(t.uploadSessionId),
    index('lessons_institution_section_status_idx').on(t.institutionId, t.sectionId, t.status),
    index('lessons_institution_status_idx').on(t.institutionId, t.status),
    index('lessons_asset_idx').on(t.assetId),
    index('lessons_blob_idx').on(t.blobId),
  ],
);

export const mediaRenditions = pgTable(
  'media_renditions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    institutionId: uuid('institution_id')
      .notNull()
      .references(() => institutions.id, { onDelete: 'cascade' }),
    lessonId: uuid('lesson_id')
      .notNull()
      .references(() => lessons.id, { onDelete: 'cascade' }),
    name: text('name').$type<RenditionName>().notNull(),
    width: integer('width').notNull(),
    height: integer('height').notNull(),
    bandwidth: integer('bandwidth').notNull(),
    status: text('status').$type<RenditionStatus>().notNull().default('pending'),
    playlistKey: text('playlist_key'),
    /** AES-128 key encrypted at rest with ENCRYPTION_KEY (level-2 HLS option). */
    encryptionKeyEncrypted: text('encryption_key_encrypted'),
    errorMessage: text('error_message'),
    readyAt: timestamp('ready_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    uniqueIndex('media_renditions_lesson_name_uq').on(t.lessonId, t.name),
    index('media_renditions_institution_lesson_idx').on(t.institutionId, t.lessonId),
  ],
);

export const transcodeChunks = pgTable(
  'transcode_chunks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    institutionId: uuid('institution_id')
      .notNull()
      .references(() => institutions.id, { onDelete: 'cascade' }),
    lessonId: uuid('lesson_id')
      .notNull()
      .references(() => lessons.id, { onDelete: 'cascade' }),
    rendition: text('rendition').$type<RenditionName>().notNull(),
    chunkIndex: integer('chunk_index').notNull(),
    startMs: integer('start_ms').notNull(),
    endMs: integer('end_ms').notNull(),
    status: text('status').$type<TranscodeChunkStatus>().notNull().default('pending'),
    progress: integer('progress').notNull().default(0),
    attempts: integer('attempts').notNull().default(0),
    storageKey: text('storage_key'),
    errorCode: text('error_code'),
    errorMessage: text('error_message'),
    startedAt: timestamp('started_at', { withTimezone: true }),
    readyAt: timestamp('ready_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    uniqueIndex('transcode_chunks_lesson_rendition_chunk_uq').on(
      t.lessonId,
      t.rendition,
      t.chunkIndex,
    ),
    index('transcode_chunks_institution_lesson_status_idx').on(
      t.institutionId,
      t.lessonId,
      t.status,
    ),
  ],
);

export const transcripts = pgTable(
  'transcripts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    institutionId: uuid('institution_id')
      .notNull()
      .references(() => institutions.id, { onDelete: 'cascade' }),
    lessonId: uuid('lesson_id')
      .notNull()
      .references(() => lessons.id, { onDelete: 'cascade' }),
    language: text('language').notNull().default('en'),
    status: text('status').$type<TranscriptStatus>().notNull().default('pending'),
    provider: text('provider'),
    model: text('model'),
    vttKey: text('vtt_key'),
    text: text('text'),
    segments: jsonb('segments').$type<TranscriptSegment[]>().notNull().default([]),
    errorMessage: text('error_message'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    uniqueIndex('transcripts_lesson_language_uq').on(t.lessonId, t.language),
    index('transcripts_institution_lesson_idx').on(t.institutionId, t.lessonId),
  ],
);

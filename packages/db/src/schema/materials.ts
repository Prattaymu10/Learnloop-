import {
  bigint,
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
import { institutions, users } from './tenancy.js';

/**
 * Storage, upload sessions and lesson materials (Phase 2, Module 2).
 *
 * Lifecycle:
 *  - `upload_sessions`: resumable chunked upload session (received chunk indexes,
 *    expected SHA-256, 24 h expiry) with a quota reservation held in
 *    `institutions.storage_reserved_bytes`
 *  - `uploads`: completed quarantine object; scanned by the worker then either
 *    promoted to a content-addressable `storage_blobs` row or marked infected
 *  - `storage_blobs`: content-addressable blobs `blobs/ab/cd/<sha256>` with
 *    ref-counting; zero-ref blobs are garbage-collected after a grace period
 *  - `lesson_materials`: section-scoped material metadata pointing at a clean blob
 */

export type UploadContext = 'lesson' | 'submission' | 'avatar';
export type UploadSessionStatus = 'open' | 'completed' | 'aborted' | 'expired';
export type UploadStatus = 'quarantined' | 'scanning' | 'clean' | 'infected' | 'rejected';
export type MaterialStatus = 'clean' | 'deleted';

export const storageBlobs = pgTable(
  'storage_blobs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    institutionId: uuid('institution_id')
      .notNull()
      .references(() => institutions.id, { onDelete: 'cascade' }),
    sha256: text('sha256').notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
    mimeType: text('mime_type'),
    storageKey: text('storage_key').notNull(),
    refCount: integer('ref_count').notNull().default(0),
    orphanedAt: timestamp('orphaned_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    uniqueIndex('storage_blobs_institution_sha_uq').on(t.institutionId, t.sha256),
    index('storage_blobs_institution_orphaned_idx').on(t.institutionId, t.orphanedAt),
  ],
);

export const uploadSessions = pgTable(
  'upload_sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    institutionId: uuid('institution_id')
      .notNull()
      .references(() => institutions.id, { onDelete: 'cascade' }),
    sectionId: uuid('section_id').references(() => sections.id, { onDelete: 'cascade' }),
    createdByUserId: uuid('created_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    context: text('context').$type<UploadContext>().notNull().default('lesson'),
    originalFilename: text('original_filename').notNull(),
    mimeType: text('mime_type'),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
    expectedSha256: text('expected_sha256'),
    chunkSizeBytes: integer('chunk_size_bytes').notNull(),
    totalChunks: integer('total_chunks').notNull(),
    /** Received chunk indexes; sorted chunk bitmap (0..totalChunks-1). */
    receivedChunks: integer('received_chunks').array().notNull(),
    /** S3 multipart upload id (S3 driver only); local sessions stage chunk files. */
    driverUploadId: text('driver_upload_id'),
    /** ETags returned by S3 UploadPart, keyed by chunk index. */
    chunkEtags: jsonb('chunk_etags').$type<Record<string, string>>().notNull().default({}),
    status: text('status').$type<UploadSessionStatus>().notNull().default('open'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    index('upload_sessions_institution_status_idx').on(t.institutionId, t.status, t.expiresAt),
    index('upload_sessions_section_idx').on(t.institutionId, t.sectionId),
  ],
);

export const uploads = pgTable(
  'uploads',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    institutionId: uuid('institution_id')
      .notNull()
      .references(() => institutions.id, { onDelete: 'cascade' }),
    uploadSessionId: uuid('upload_session_id')
      .references(() => uploadSessions.id, { onDelete: 'set null' }),
    sectionId: uuid('section_id').references(() => sections.id, { onDelete: 'cascade' }),
    createdByUserId: uuid('created_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    context: text('context').$type<UploadContext>().notNull().default('lesson'),
    originalFilename: text('original_filename').notNull(),
    mimeType: text('mime_type'),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
    sha256: text('sha256').notNull(),
    status: text('status').$type<UploadStatus>().notNull().default('quarantined'),
    /** Quarantine object key until the scanner promotes it to a blob. */
    storageKey: text('storage_key').notNull(),
    blobId: uuid('blob_id').references(() => storageBlobs.id, { onDelete: 'set null' }),
    scanNote: text('scan_note'),
    scannedAt: timestamp('scanned_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    index('uploads_institution_section_status_idx').on(t.institutionId, t.sectionId, t.status),
    index('uploads_institution_sha_idx').on(t.institutionId, t.sha256),
    index('uploads_blob_idx').on(t.blobId),
  ],
);

export const lessonMaterials = pgTable(
  'lesson_materials',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    institutionId: uuid('institution_id')
      .notNull()
      .references(() => institutions.id, { onDelete: 'cascade' }),
    sectionId: uuid('section_id')
      .notNull()
      .references(() => sections.id, { onDelete: 'cascade' }),
    uploadId: uuid('upload_id').references(() => uploads.id, { onDelete: 'set null' }),
    blobId: uuid('blob_id')
      .notNull()
      .references(() => storageBlobs.id, { onDelete: 'restrict' }),
    title: text('title').notNull(),
    description: text('description'),
    originalFilename: text('original_filename').notNull(),
    mimeType: text('mime_type'),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
    sha256: text('sha256').notNull(),
    status: text('status').$type<MaterialStatus>().notNull().default('clean'),
    uploadedByUserId: uuid('uploaded_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('lesson_materials_upload_uq').on(t.uploadId),
    index('lesson_materials_institution_section_idx').on(
      t.institutionId,
      t.sectionId,
      t.status,
    ),
    index('lesson_materials_blob_idx').on(t.blobId),
  ],
);

import type { Readable } from 'node:stream';

/** Inclusive byte range; `end` omitted means "to the end of the object". */
export interface StorageByteRange {
  start: number;
  end?: number;
}

export interface PutStreamOptions {
  contentType?: string;
  contentLength?: number;
}

export interface PutStreamResult {
  key: string;
  sizeBytes: number;
  /** Present when the driver hashed the stream while persisting it (local chunk assembly). */
  sha256?: string;
}

export interface StorageStat {
  sizeBytes: number;
  contentType?: string;
}

export interface PresignOptions {
  contentType?: string;
  expiresInSeconds?: number;
}

export interface PresignedUrl {
  url: string;
  method: 'GET' | 'PUT';
  headers?: Record<string, string>;
  expiresAt: string;
}

export interface ChunkedUploadHandle {
  uploadId: string;
}

export interface CompletedChunkPart {
  /** 1-based part number (chunk index + 1). */
  partNumber: number;
  etag: string;
}

/**
 * Storage driver contract (Phase 2, Module 2). Implementations are selected by
 * configuration only (`STORAGE_DRIVER=local|s3`); callers never branch on the
 * concrete backend except through this interface.
 */
export interface StorageDriver {
  readonly kind: 'local' | 's3';

  /** Streams an object to disk/object storage atomically, returning its size. */
  putStream(key: string, stream: Readable, options?: PutStreamOptions): Promise<PutStreamResult>;

  /** Opens a readable stream for the full object or an inclusive byte range. */
  getStream(key: string, range?: StorageByteRange): Promise<Readable>;

  /** Deletes an object; succeeds when the object is already absent. */
  delete(key: string): Promise<void>;

  /** Moves an object atomically where the backend allows (local rename / S3 copy+delete). */
  move(fromKey: string, toKey: string): Promise<void>;

  exists(key: string): Promise<boolean>;

  stat(key: string): Promise<StorageStat | null>;

  /** Presigned direct PUT; local disk cannot presign and returns null. */
  presignUpload(key: string, options?: PresignOptions): Promise<PresignedUrl | null>;

  /** Presigned direct GET; local disk cannot presign and returns null. */
  presignDownload(key: string, options?: PresignOptions): Promise<PresignedUrl | null>;

  /**
   * Resumable multipart upload used by the chunked upload pipeline. Local disk
   * stages part files and assembles them atomically on completion (hashing on
   * the fly); S3 maps calls onto CreateMultipartUpload/UploadPart/Complete.
   */
  beginChunkedUpload(key: string, options?: PutStreamOptions): Promise<ChunkedUploadHandle>;
  uploadChunk(
    key: string,
    uploadId: string,
    partNumber: number,
    stream: Readable,
    contentLength: number,
  ): Promise<{ etag: string }>;
  completeChunkedUpload(
    key: string,
    uploadId: string,
    parts: CompletedChunkPart[],
  ): Promise<PutStreamResult>;
  abortChunkedUpload(key: string, uploadId: string): Promise<void>;

  /** Optional housekeeping hook: remove orphaned temp files older than maxAgeMs. */
  cleanupTemp?(maxAgeMs: number): Promise<number>;
}

export const STORAGE_DRIVER = Symbol('LEARNLOOP_STORAGE_DRIVER');

/** Valid object keys are relative, slash-separated and never traverse upwards. */
export const STORAGE_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

export function assertStorageKey(key: string): void {
  if (
    !key ||
    key.length > 1024 ||
    !STORAGE_KEY_PATTERN.test(key) ||
    key.includes('//') ||
    key.split('/').some((segment) => segment === '.' || segment === '..')
  ) {
    throw new Error(`Invalid storage key: ${key}`);
  }
}

export function validateByteRange(
  range: StorageByteRange | undefined,
  sizeBytes: number,
): { start: number; end: number } | null {
  if (!range) return null;
  const start = range.start;
  const end = range.end ?? sizeBytes - 1;
  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    end < start ||
    start >= sizeBytes ||
    end >= sizeBytes
  ) {
    return null;
  }
  return { start, end };
}

import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  assertStorageKey,
  type ChunkedUploadHandle,
  type CompletedChunkPart,
  type PresignedUrl,
  type PresignOptions,
  type PutStreamOptions,
  type PutStreamResult,
  type StorageByteRange,
  type StorageDriver,
  type StorageStat,
} from './storage.types.js';

export interface S3DriverConfig {
  endpoint: string;
  region: string;
  accessKey: string;
  secretKey: string;
  bucket: string;
  forcePathStyle: boolean;
}

/**
 * S3/MinIO storage driver. Presigned direct uploads/downloads use the same
 * credentials; resumable uploads map chunks to a single S3 multipart upload
 * (`CreateMultipartUpload` → `UploadPart` → `CompleteMultipartUpload`).
 */
export class S3Driver implements StorageDriver {
  readonly kind = 's3' as const;
  private readonly client: S3Client;
  private readonly bucket: string;

  constructor(config: S3DriverConfig) {
    this.bucket = config.bucket;
    this.client = new S3Client({
      endpoint: config.endpoint || undefined,
      region: config.region,
      forcePathStyle: config.forcePathStyle,
      credentials: {
        accessKeyId: config.accessKey,
        secretAccessKey: config.secretKey,
      },
    });
  }

  async putStream(
    key: string,
    stream: Readable,
    options?: PutStreamOptions,
  ): Promise<PutStreamResult> {
    assertStorageKey(key);
    if (options?.contentLength !== undefined) {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: stream,
          ContentType: options.contentType,
          ContentLength: options.contentLength,
        }),
      );
      return { key, sizeBytes: options.contentLength };
    }
    // S3 PutObject generally needs a known Content-Length; buffer small streams
    // only when the caller did not supply one (large uploads use chunking).
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
    }
    const body = Buffer.concat(chunks);
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: options?.contentType,
        ContentLength: body.length,
      }),
    );
    return { key, sizeBytes: body.length };
  }

  async getStream(key: string, range?: StorageByteRange): Promise<Readable> {
    assertStorageKey(key);
    const response = await this.client.send(
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ...(range
          ? { Range: `bytes=${range.start}-${range.end !== undefined ? range.end : ''}` }
          : {}),
      }),
    );
    if (!response.Body) throw new Error('Storage object has no body');
    return response.Body as Readable;
  }

  async delete(key: string): Promise<void> {
    assertStorageKey(key);
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }

  async move(fromKey: string, toKey: string): Promise<void> {
    assertStorageKey(fromKey);
    assertStorageKey(toKey);
    await this.client.send(
      new CopyObjectCommand({
        Bucket: this.bucket,
        CopySource: `${this.bucket}/${encodeURIComponent(fromKey).replace(/%2F/g, '/')}`,
        Key: toKey,
      }),
    );
    await this.delete(fromKey);
  }

  async exists(key: string): Promise<boolean> {
    return (await this.stat(key)) !== null;
  }

  async stat(key: string): Promise<StorageStat | null> {
    assertStorageKey(key);
    try {
      const response = await this.client.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: key }),
      );
      return {
        sizeBytes: Number(response.ContentLength ?? 0),
        ...(response.ContentType ? { contentType: response.ContentType } : {}),
      };
    } catch (error) {
      const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata
        ?.httpStatusCode;
      if (status === 404) return null;
      throw error;
    }
  }

  async presignUpload(key: string, options?: PresignOptions): Promise<PresignedUrl | null> {
    assertStorageKey(key);
    const expiresIn = options?.expiresInSeconds ?? 900;
    const url = await getSignedUrl(
      this.client,
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ContentType: options?.contentType,
      }),
      { expiresIn },
    );
    return {
      url,
      method: 'PUT',
      headers: options?.contentType ? { 'content-type': options.contentType } : undefined,
      expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString(),
    };
  }

  async presignDownload(key: string, options?: PresignOptions): Promise<PresignedUrl | null> {
    assertStorageKey(key);
    const expiresIn = options?.expiresInSeconds ?? 900;
    const url = await getSignedUrl(
      this.client,
      new GetObjectCommand({ Bucket: this.bucket, Key: key }),
      { expiresIn },
    );
    return {
      url,
      method: 'GET',
      expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString(),
    };
  }

  async beginChunkedUpload(key: string, options?: PutStreamOptions): Promise<ChunkedUploadHandle> {
    assertStorageKey(key);
    const response = await this.client.send(
      new CreateMultipartUploadCommand({
        Bucket: this.bucket,
        Key: key,
        ContentType: options?.contentType,
      }),
    );
    if (!response.UploadId) throw new Error('S3 did not return a multipart upload id');
    return { uploadId: response.UploadId };
  }

  async uploadChunk(
    key: string,
    uploadId: string,
    partNumber: number,
    stream: Readable,
    contentLength: number,
  ): Promise<{ etag: string }> {
    assertStorageKey(key);
    const response = await this.client.send(
      new UploadPartCommand({
        Bucket: this.bucket,
        Key: key,
        UploadId: uploadId,
        PartNumber: partNumber,
        Body: stream,
        ContentLength: contentLength,
      }),
    );
    if (!response.ETag) throw new Error('S3 did not return an ETag for upload part');
    return { etag: response.ETag };
  }

  async completeChunkedUpload(
    key: string,
    uploadId: string,
    parts: CompletedChunkPart[],
  ): Promise<PutStreamResult> {
    assertStorageKey(key);
    const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
    await this.client.send(
      new CompleteMultipartUploadCommand({
        Bucket: this.bucket,
        Key: key,
        UploadId: uploadId,
        MultipartUpload: {
          Parts: sorted.map((part) => ({ PartNumber: part.partNumber, ETag: part.etag })),
        },
      }),
    );
    const stat = await this.stat(key);
    return { key, sizeBytes: stat?.sizeBytes ?? 0 };
  }

  async abortChunkedUpload(key: string, uploadId: string): Promise<void> {
    assertStorageKey(key);
    await this.client
      .send(
        new AbortMultipartUploadCommand({
          Bucket: this.bucket,
          Key: key,
          UploadId: uploadId,
        }),
      )
      .catch(() => undefined);
  }
}

/** Helper used by tests and services that need a deterministic upload key. */
export function chunkUploadKey(prefix: string): string {
  return `${prefix}/${randomUUID()}`;
}

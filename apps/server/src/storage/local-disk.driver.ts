import { createHash, randomUUID } from 'node:crypto';
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  promises as fs,
} from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import {
  assertStorageKey,
  validateByteRange,
  type ChunkedUploadHandle,
  type CompletedChunkPart,
  type PresignedUrl,
  type PutStreamOptions,
  type PutStreamResult,
  type StorageByteRange,
  type StorageDriver,
  type StorageStat,
} from './storage.types.js';

/**
 * Local-disk storage driver.
 *
 * Every write streams to a unique sibling temp file, fsyncs it, then atomically
 * renames it into place — a crash or partial upload never leaves a half-written
 * object at the final key. Chunked uploads stage parts under `.parts/<uploadId>`
 * and concatenate them through a SHA-256 transform into the same atomic writer.
 */
export class LocalDiskDriver implements StorageDriver {
  readonly kind = 'local' as const;
  private readonly root: string;

  constructor(root: string) {
    this.root = path.resolve(root);
    mkdirSync(this.root, { recursive: true });
  }

  private resolveKey(key: string): string {
    assertStorageKey(key);
    const full = path.resolve(this.root, key);
    const prefix = this.root.endsWith(path.sep) ? this.root : `${this.root}${path.sep}`;
    if (!full.startsWith(prefix)) throw new Error(`Storage key escapes root: ${key}`);
    return full;
  }

  private partsDir(uploadId: string): string {
    if (!/^[A-Za-z0-9-]+$/.test(uploadId)) throw new Error('Invalid local upload id');
    return path.resolve(this.root, '.parts', uploadId);
  }

  private async fsyncFile(filePath: string): Promise<void> {
    const handle = await fs.open(filePath, 'r+');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  /** Streams to a sibling temp file, fsyncs, then atomically renames into `dest`. */
  private async writeAtomic(
    dest: string,
    stream: Readable,
    options?: PutStreamOptions,
  ): Promise<number> {
    const dir = path.dirname(dest);
    await fs.mkdir(dir, { recursive: true });
    const temp = path.join(dir, `.tmp-${randomUUID()}`);
    try {
      await pipeline(stream, createWriteStream(temp, { flags: 'wx' }));
      const stat = await fs.stat(temp);
      if (options?.contentLength !== undefined && stat.size !== options.contentLength) {
        throw new Error(
          `Stream size ${stat.size} did not match declared length ${options.contentLength}`,
        );
      }
      await this.fsyncFile(temp);
      await fs.rename(temp, dest);
      // Best-effort directory fsync so the rename is durable after a crash.
      try {
        const dirHandle = await fs.open(dir, 'r');
        try {
          await dirHandle.sync();
        } finally {
          await dirHandle.close();
        }
      } catch {
        // Windows does not allow fsync on directory handles; rename durability
        // follows the platform semantics there.
      }
      return stat.size;
    } catch (error) {
      await fs.unlink(temp).catch(() => undefined);
      throw error;
    }
  }

  async putStream(
    key: string,
    stream: Readable,
    options?: PutStreamOptions,
  ): Promise<PutStreamResult> {
    const dest = this.resolveKey(key);
    const sizeBytes = await this.writeAtomic(dest, stream, options);
    return { key, sizeBytes };
  }

  async getStream(key: string, range?: StorageByteRange): Promise<Readable> {
    const full = this.resolveKey(key);
    const stat = await fs.stat(full).catch(() => null);
    if (!stat || !stat.isFile()) {
      const error = new Error('Storage object not found') as NodeJS.ErrnoException;
      error.code = 'ENOENT';
      throw error;
    }
    const valid = validateByteRange(range, stat.size);
    if (range && !valid) {
      const error = new Error('Invalid storage byte range') as NodeJS.ErrnoException;
      error.code = 'ERANGE';
      throw error;
    }
    if (valid) {
      return createReadStream(full, { start: valid.start, end: valid.end });
    }
    return createReadStream(full);
  }

  async delete(key: string): Promise<void> {
    const full = this.resolveKey(key);
    await fs.unlink(full).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }

  async move(fromKey: string, toKey: string): Promise<void> {
    const from = this.resolveKey(fromKey);
    const to = this.resolveKey(toKey);
    await fs.mkdir(path.dirname(to), { recursive: true });
    try {
      await fs.rename(from, to);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
      const stream = await this.getStream(fromKey);
      await this.putStream(toKey, stream);
      await this.delete(fromKey);
    }
  }

  async exists(key: string): Promise<boolean> {
    return existsSync(this.resolveKey(key));
  }

  async stat(key: string): Promise<StorageStat | null> {
    const full = this.resolveKey(key);
    try {
      const stat = await fs.stat(full);
      if (!stat.isFile()) return null;
      return { sizeBytes: stat.size };
    } catch {
      return null;
    }
  }

  async presignUpload(_key: string, _options?: PutStreamOptions): Promise<PresignedUrl | null> {
    return null;
  }

  async presignDownload(_key: string, _options?: PutStreamOptions): Promise<PresignedUrl | null> {
    return null;
  }

  async beginChunkedUpload(_key: string, _options?: PutStreamOptions): Promise<ChunkedUploadHandle> {
    const uploadId = randomUUID();
    await fs.mkdir(this.partsDir(uploadId), { recursive: true });
    return { uploadId };
  }

  async uploadChunk(
    _key: string,
    uploadId: string,
    partNumber: number,
    stream: Readable,
    contentLength: number,
  ): Promise<{ etag: string }> {
    if (!Number.isInteger(partNumber) || partNumber < 1) {
      throw new Error('partNumber must be a positive integer');
    }
    const dir = this.partsDir(uploadId);
    const partPath = path.join(dir, String(partNumber));
    const sizeBytes = await this.writeAtomic(partPath, stream, { contentLength });
    const digest = createHash('sha256').update(`${sizeBytes}`).digest('hex');
    return { etag: `"${digest}"` };
  }

  async completeChunkedUpload(
    key: string,
    uploadId: string,
    parts: CompletedChunkPart[],
  ): Promise<PutStreamResult> {
    const dir = this.partsDir(uploadId);
    const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
    if (sorted.length === 0) throw new Error('Cannot complete an upload with no parts');
    const hash = createHash('sha256');
    let sizeBytes = 0;
    async function* concatenated() {
      for (const part of sorted) {
        const partPath = path.join(dir, String(part.partNumber));
        const source = createReadStream(partPath);
        for await (const chunk of source) {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
          hash.update(buffer);
          sizeBytes += buffer.length;
          yield buffer;
        }
      }
    }
    // The generator hashes on the fly while putStream writes temp → fsync → rename.
    try {
      const result = await this.putStream(key, Readable.from(concatenated()));
      await fs.rm(dir, { recursive: true, force: true });
      return { key: result.key, sizeBytes, sha256: hash.digest('hex') };
    } catch (error) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }

  async abortChunkedUpload(_key: string, uploadId: string): Promise<void> {
    const dir = this.partsDir(uploadId);
    await fs.rm(dir, { recursive: true, force: true });
  }

  /** Removes stale `.tmp-*` files and abandoned `.parts` staging directories. */
  async cleanupTemp(maxAgeMs: number): Promise<number> {
    const cutoff = Date.now() - maxAgeMs;
    let removed = 0;
    const walk = async (dir: string): Promise<void> => {
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === '.parts') {
            const partDirs = await fs
              .readdir(full, { withFileTypes: true })
              .catch(() => []);
            for (const partDir of partDirs) {
              const partPath = path.join(full, partDir.name);
              try {
                const stat = await fs.stat(partPath);
                if (stat.mtimeMs < cutoff) {
                  await fs.rm(partPath, { recursive: true, force: true });
                  removed += 1;
                }
              } catch {
                // raced with another cleanup
              }
            }
            continue;
          }
          await walk(full);
        } else if (entry.name.startsWith('.tmp-')) {
          try {
            const stat = await fs.stat(full);
            if (stat.mtimeMs < cutoff) {
              await fs.unlink(full);
              removed += 1;
            }
          } catch {
            // raced with another cleanup
          }
        }
      }
    };
    await walk(this.root);
    return removed;
  }
}

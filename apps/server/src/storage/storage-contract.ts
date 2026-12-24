import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import type { StorageDriver } from './storage.types.js';

/**
 * Shared StorageDriver contract (Phase 2, Module 2).
 *
 * Runs the same assertions against LocalDiskDriver and S3Driver (MinIO) so both
 * implementations satisfy `putStream` (atomic write), ranged `getStream`,
 * `move`, `exists`/`stat`, presign semantics and resumable chunked uploads.
 * Used by the vitest contract tests and by the Phase 2 verifier.
 */

export interface ContractCheck {
  name: string;
  passed: boolean;
  detail?: unknown;
}

function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

async function collect(stream: AsyncIterable<unknown>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const raw of stream) {
    chunks.push(Buffer.isBuffer(raw) ? raw : Buffer.from(raw as Uint8Array));
  }
  return Buffer.concat(chunks);
}

export async function runStorageContract(
  driver: StorageDriver,
  prefix: string,
): Promise<ContractCheck[]> {
  const results: ContractCheck[] = [];
  const run = async (name: string, fn: () => Promise<void>): Promise<void> => {
    try {
      await fn();
      results.push({ name, passed: true });
    } catch (error) {
      results.push({
        name,
        passed: false,
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  };
  const assert = (condition: unknown, message: string): void => {
    if (!condition) throw new Error(message);
  };
  const base = `${prefix}/${randomUUID()}`;
  const partBytes = driver.kind === 's3' ? 5 * 1024 * 1024 : 64 * 1024;
  const payload = Buffer.alloc(partBytes + 4096);
  for (let index = 0; index < payload.length; index += 1) {
    payload[index] = index % 251;
  }
  const expectedSha = sha256(payload);
  const fullKey = `${base}/full.bin`;
  const movedKey = `${base}/moved.bin`;

  await run('putStream writes the object and reports its size', async () => {
    const stream = Readable.from([
      payload.subarray(0, Math.floor(payload.length / 2)),
      payload.subarray(Math.floor(payload.length / 2)),
    ]);
    const result = await driver.putStream(fullKey, stream, {
      contentType: 'application/octet-stream',
      contentLength: payload.length,
    });
    assert(result.key === fullKey, 'result key mismatch');
    assert(result.sizeBytes === payload.length, `size ${result.sizeBytes}`);
    assert(await driver.exists(fullKey), 'object should exist');
    const stat = await driver.stat(fullKey);
    assert(stat?.sizeBytes === payload.length, `stat size ${stat?.sizeBytes}`);
  });

  await run('getStream returns full content and inclusive byte ranges', async () => {
    const full = await collect(await driver.getStream(fullKey));
    assert(sha256(full) === expectedSha, 'full content hash mismatch');
    const ranged = await collect(await driver.getStream(fullKey, { start: 10, end: 25 }));
    assert(ranged.equals(payload.subarray(10, 26)), 'range 10-25 mismatch');
    const tail = await collect(await driver.getStream(fullKey, { start: 100 }));
    assert(tail.equals(payload.subarray(100)), 'open-ended range mismatch');
  });

  if (driver.kind === 'local') {
    await run('putStream rejects a content length mismatch without leaving a file', async () => {
      const key = `${base}/mismatch.bin`;
      let failed = false;
      try {
        await driver.putStream(key, Readable.from([Buffer.from('abc')]), { contentLength: 99 });
      } catch {
        failed = true;
      }
      assert(failed, 'expected a length mismatch error');
      assert(!(await driver.exists(key)), 'partial object must not exist');
    });
  }

  await run('move renames an object and delete removes it idempotently', async () => {
    await driver.move(fullKey, movedKey);
    assert(!(await driver.exists(fullKey)), 'source should be gone after move');
    assert(await driver.exists(movedKey), 'destination should exist');
    const moved = await collect(await driver.getStream(movedKey));
    assert(sha256(moved) === expectedSha, 'moved content mismatch');
    await driver.delete(movedKey);
    await driver.delete(movedKey);
    assert(!(await driver.exists(movedKey)), 'object should be deleted');
    assert((await driver.stat(movedKey)) === null, 'stat after delete should be null');
  });

  await run('presignUpload/presignDownload follow the driver capabilities', async () => {
    const key = `${base}/presign.bin`;
    const upload = await driver.presignUpload(key, { contentType: 'text/plain', expiresInSeconds: 120 });
    const download = await driver.presignDownload(key, { expiresInSeconds: 120 });
    if (driver.kind === 'local') {
      assert(upload === null && download === null, 'local disk cannot presign URLs');
      return;
    }
    if (!upload || upload.method !== 'PUT' || !upload.url.includes(key)) {
      throw new Error('upload presign missing');
    }
    if (!download || download.method !== 'GET' || !download.url.includes(key)) {
      throw new Error('download presign missing');
    }
    const body = Buffer.from('presigned upload body');
    const put = await fetch(upload.url, {
      method: 'PUT',
      headers: upload.headers,
      body,
    });
    assert(put.ok, `presigned PUT failed with ${put.status}`);
    const get = await fetch(download.url);
    assert(get.ok, `presigned GET failed with ${get.status}`);
    assert(Buffer.from(await get.arrayBuffer()).equals(body), 'presigned content mismatch');
    await driver.delete(key);
  });

  await run('chunked upload stages parts and assembles atomically with SHA-256', async () => {
    const key = `${base}/chunked.bin`;
    const handle = await driver.beginChunkedUpload(key, {
      contentType: 'application/octet-stream',
      contentLength: payload.length,
    });
    assert(handle.uploadId.length > 0, 'missing upload id');
    const part1 = payload.subarray(0, partBytes);
    const part2 = payload.subarray(partBytes);
    const p1 = await driver.uploadChunk(
      key,
      handle.uploadId,
      1,
      Readable.from([part1]),
      part1.length,
    );
    const p2 = await driver.uploadChunk(
      key,
      handle.uploadId,
      2,
      Readable.from([part2]),
      part2.length,
    );
    assert(p1.etag.length > 0 && p2.etag.length > 0, 'missing part etags');
    const complete = await driver.completeChunkedUpload(key, handle.uploadId, [
      { partNumber: 1, etag: p1.etag },
      { partNumber: 2, etag: p2.etag },
    ]);
    assert(complete.sizeBytes === payload.length, `assembled size ${complete.sizeBytes}`);
    if (driver.kind === 'local') {
      assert(complete.sha256 === expectedSha, `assembled sha ${complete.sha256}`);
    }
    const assembled = await collect(await driver.getStream(key));
    assert(sha256(assembled) === expectedSha, 'assembled content hash mismatch');
    await driver.delete(key);
  });

  await run('chunked uploads can be aborted without persisting an object', async () => {
    const key = `${base}/aborted.bin`;
    const handle = await driver.beginChunkedUpload(key);
    const p1 = await driver.uploadChunk(
      key,
      handle.uploadId,
      1,
      Readable.from([Buffer.from('partial')]),
      7,
    );
    assert(p1.etag.length > 0, 'missing etag');
    await driver.abortChunkedUpload(key, handle.uploadId);
    assert(!(await driver.exists(key)), 'aborted upload must not persist an object');
  });

  return results;
}

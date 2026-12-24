/**
 * Streaming-upload memory benchmark (Phase 2, roadmap item 3).
 *
 * Runs N concurrent streaming writes through LocalDiskDriver.putStream with a
 * hash-on-the-fly transform in the source stream — the same shape as
 * completeChunkedUpload's concatenation generator (hash -> temp file -> fsync
 * -> atomic rename). It samples process memory while the uploads run and fails
 * if peak RSS growth exceeds the configured budget.
 *
 * Env:
 *   BENCH_CONCURRENCY          concurrent uploads (default 10)
 *   BENCH_SIZE_MB              size of each upload in MiB (default 2048)
 *   BENCH_MAX_RSS_GROWTH_MB    fail threshold for peak RSS growth (default 512)
 *   BENCH_DIR                  base directory for the temp storage root
 *   BENCH_KEEP                 set to "1" to keep the written files for inspection
 */
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { LocalDiskDriver } from './local-disk.driver';

const MIB = 1024 * 1024;

function intFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}

interface MemorySample {
  rss: number;
  heapUsed: number;
  external: number;
  arrayBuffers: number;
}

function sampleMemory(): MemorySample {
  const usage = process.memoryUsage();
  return {
    rss: usage.rss,
    heapUsed: usage.heapUsed,
    external: usage.external,
    arrayBuffers: usage.arrayBuffers,
  };
}

function mb(bytes: number): string {
  return `${(bytes / MIB).toFixed(1)} MiB`;
}

async function main(): Promise<void> {
  const concurrency = intFromEnv('BENCH_CONCURRENCY', 10);
  const sizeMb = intFromEnv('BENCH_SIZE_MB', 2048);
  const maxGrowthBytes = intFromEnv('BENCH_MAX_RSS_GROWTH_MB', 512) * MIB;
  const keep = process.env.BENCH_KEEP === '1';
  const totalBytes = concurrency * sizeMb * MIB;
  const baseDir = process.env.BENCH_DIR
    ? path.resolve(process.env.BENCH_DIR)
    : os.tmpdir();
  await fs.mkdir(baseDir, { recursive: true });
  const root = await fs.mkdtemp(path.join(baseDir, 'learnloop-stream-bench-'));
  const driver = new LocalDiskDriver(root);

  const baseline = sampleMemory();
  let peak: MemorySample = { ...baseline };
  const sampler = setInterval(() => {
    const current = sampleMemory();
    if (current.rss > peak.rss) peak = { ...peak, ...current };
    if (current.heapUsed > peak.heapUsed) peak.heapUsed = current.heapUsed;
    if (current.external > peak.external) peak.external = current.external;
    if (current.arrayBuffers > peak.arrayBuffers) peak.arrayBuffers = current.arrayBuffers;
  }, 50);

  const chunkSize = 1 * MIB;
  const chunk = Buffer.allocUnsafe(chunkSize);
  for (let i = 0; i < chunk.length; i += 1) chunk[i] = i % 251;

  console.log(
    `[bench] streaming ${concurrency} x ${sizeMb} MiB = ${mb(totalBytes)} through LocalDiskDriver.putStream (hash-on-the-fly -> temp -> fsync -> rename)`,
  );
  const startedAt = Date.now();
  let completedBytes = 0;

  const uploads = Array.from({ length: concurrency }, async (_, index) => {
    const key = `bench/upload-${index}.bin`;
    const digest = createHash('sha256');
    const expectedBytes = sizeMb * MIB;
    async function* source(): AsyncGenerator<Buffer> {
      let produced = 0;
      while (produced < expectedBytes) {
        const length = Math.min(chunkSize, expectedBytes - produced);
        const slice = length === chunkSize ? chunk : chunk.subarray(0, length);
        digest.update(slice);
        produced += length;
        yield slice;
      }
    }
    const result = await driver.putStream(key, Readable.from(source()), {
      contentLength: expectedBytes,
    });
    completedBytes += result.sizeBytes;
    return { key, sizeBytes: result.sizeBytes, sha256: digest.digest('hex') };
  });

  let results: Array<{ key: string; sizeBytes: number; sha256: string }>;
  try {
    results = await Promise.all(uploads);
  } finally {
    clearInterval(sampler);
  }
  const elapsedMs = Date.now() - startedAt;
  const rssGrowth = peak.rss - baseline.rss;
  const throughputMibPerSec = completedBytes / MIB / (elapsedMs / 1000);
  const allCorrect = results.every((item) => item.sizeBytes === sizeMb * MIB);

  console.log(`[bench] completed ${results.length} uploads (${mb(completedBytes)}) in ${(elapsedMs / 1000).toFixed(1)} s`);
  console.log(`[bench] aggregate throughput: ${throughputMibPerSec.toFixed(1)} MiB/s`);
  console.log(`[bench] baseline RSS: ${mb(baseline.rss)} (heap ${mb(baseline.heapUsed)})`);
  console.log(
    `[bench] peak RSS: ${mb(peak.rss)} (heap ${mb(peak.heapUsed)}, arrayBuffers ${mb(peak.arrayBuffers)})`,
  );
  console.log(`[bench] peak RSS growth: ${mb(rssGrowth)} (budget ${mb(maxGrowthBytes)})`);
  void completedBytes;

  if (!keep) {
    for (const item of results) await driver.delete(item.key);
  }
  await fs.rm(root, { recursive: true, force: true }).catch(() => undefined);

  const passed = allCorrect && rssGrowth <= maxGrowthBytes;
  console.log(`[bench] result: ${passed ? 'PASS' : 'FAIL'}`);
  if (!passed) {
    if (!allCorrect) console.error('[bench] size mismatch in at least one upload');
    if (rssGrowth > maxGrowthBytes) console.error('[bench] RSS growth exceeded budget');
    process.exitCode = 1;
  }
}

void main().catch((error: unknown) => {
  console.error('[bench] failed:', error);
  process.exitCode = 1;
});

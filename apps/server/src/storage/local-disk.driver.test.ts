import { randomUUID } from 'node:crypto';
import { promises as fs, mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LocalDiskDriver } from './local-disk.driver';
import { runStorageContract } from './storage-contract';

describe('LocalDiskDriver', () => {
  let root: string;
  let driver: LocalDiskDriver;

  beforeAll(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'learnloop-local-storage-'));
    driver = new LocalDiskDriver(root);
  });

  afterAll(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('satisfies the shared storage driver contract', async () => {
    const checks = await runStorageContract(driver, `local-${randomUUID()}`);
    const failures = checks.filter((check) => !check.passed);
    expect(failures).toEqual([]);
    expect(checks.length).toBeGreaterThanOrEqual(6);
  });

  it('leaves no sibling temp files after atomic writes', async () => {
    const key = 'atomic/clean.bin';
    await driver.putStream(key, Readable.from([Buffer.from('hello')]));
    const entries = await fs.readdir(path.join(root, 'atomic'));
    expect(entries).toEqual(['clean.bin']);
    expect(await driver.exists(key)).toBe(true);
  });

  it('rejects invalid keys and path traversal', async () => {
    expect(() => driver['resolveKey']('../escape')).toThrow(/Invalid storage key/);
    await expect(driver.exists('..')).rejects.toThrow();
    await expect(driver.getStream('../escape')).rejects.toThrow();
  });

  it('throws ENOENT for a missing object and ERANGE for an invalid range', async () => {
    await expect(driver.getStream('missing.bin')).rejects.toMatchObject({ code: 'ENOENT' });
    await driver.putStream('short.bin', Readable.from([Buffer.from('12345')]));
    await expect(driver.getStream('short.bin', { start: 0, end: 9 })).rejects.toMatchObject({
      code: 'ERANGE',
    });
  });

  it('removes stale temp files and abandoned staging directories via cleanupTemp', async () => {
    const staleTemp = path.join(root, 'stale', '.tmp-old');
    await fs.mkdir(path.dirname(staleTemp), { recursive: true });
    await fs.writeFile(staleTemp, 'partial');
    const old = new Date(Date.now() - 48 * 3_600_000);
    await fs.utimes(staleTemp, old, old);
    const handle = await driver.beginChunkedUpload('abandoned.bin');
    await driver.uploadChunk(
      'abandoned.bin',
      handle.uploadId,
      1,
      Readable.from([Buffer.from('part')]),
      4,
    );
    const partsDir = path.join(root, '.parts', handle.uploadId);
    const oldDir = new Date(Date.now() - 48 * 3_600_000);
    await fs.utimes(partsDir, oldDir, oldDir);

    const removed = await driver.cleanupTemp(24 * 3_600_000);
    expect(removed).toBeGreaterThanOrEqual(2);
    expect(await fs.stat(staleTemp).catch(() => null)).toBeNull();
    expect(await fs.stat(partsDir).catch(() => null)).toBeNull();
  });
});

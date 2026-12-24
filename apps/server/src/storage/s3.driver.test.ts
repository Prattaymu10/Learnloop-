import { randomUUID } from 'node:crypto';
import net from 'node:net';
import { describe, expect, it } from 'vitest';
import { S3Driver, type S3DriverConfig } from './s3.driver';
import { runStorageContract } from './storage-contract';

function configFromEnv(): S3DriverConfig {
  const endpoint = process.env.S3_ENDPOINT ?? 'http://localhost:9000';
  return {
    endpoint,
    region: process.env.S3_REGION ?? 'us-east-1',
    accessKey: process.env.S3_ACCESS_KEY ?? 'learnloop',
    secretKey: process.env.S3_SECRET_KEY ?? 'learnloop-secret',
    bucket: process.env.S3_BUCKET ?? 'learnloop',
    forcePathStyle: (process.env.S3_FORCE_PATH_STYLE ?? 'true') !== 'false',
  };
}

function endpointReachable(endpoint: string): Promise<boolean> {
  return new Promise((resolve) => {
    let url: URL;
    try {
      url = new URL(endpoint);
    } catch {
      resolve(false);
      return;
    }
    const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
    const socket = net.createConnection({ host: url.hostname, port });
    const timer = setTimeout(() => {
      socket.destroy();
      resolve(false);
    }, 1200);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.end();
      resolve(true);
    });
    socket.once('error', () => {
      clearTimeout(timer);
      socket.destroy();
      resolve(false);
    });
  });
}

const config = configFromEnv();

describe('S3Driver (MinIO contract)', () => {
  const driver = new S3Driver(config);

  it('satisfies the shared storage driver contract against MinIO', async (context) => {
    if (!(await endpointReachable(config.endpoint))) {
      context.skip();
      return;
    }
    const prefix = `contract-${randomUUID()}`;
    const checks = await runStorageContract(driver, prefix);
    const failures = checks.filter((check) => !check.passed);
    expect(failures).toEqual([]);
    expect(checks.length).toBeGreaterThanOrEqual(6);
  }, 60_000);

  it('returns null stat and true exists semantics for missing objects', async (context) => {
    if (!(await endpointReachable(config.endpoint))) {
      context.skip();
      return;
    }
    const key = `contract-${randomUUID()}/missing.bin`;
    expect(await driver.stat(key)).toBeNull();
    expect(await driver.exists(key)).toBe(false);
    await driver.delete(key);
  });
});

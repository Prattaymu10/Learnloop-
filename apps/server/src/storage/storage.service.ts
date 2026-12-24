import { existsSync } from 'node:fs';
import path from 'node:path';
import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env';
import { LocalDiskDriver } from './local-disk.driver';
import { S3Driver } from './s3.driver';
import { STORAGE_DRIVER, type StorageDriver } from './storage.types';

/** Walks up from the runtime cwd (apps/server during dev) to the workspace root. */
export function resolveWorkspaceRoot(start: string = process.cwd()): string {
  let current = path.resolve(start);
  for (let depth = 0; depth < 6; depth += 1) {
    if (existsSync(path.join(current, 'pnpm-workspace.yaml'))) return current;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return path.resolve(start);
}

/** Resolves STORAGE_LOCAL_ROOT relative to the workspace root, not apps/server. */
export function resolveLocalStorageRoot(configured: string, start: string = process.cwd()): string {
  if (path.isAbsolute(configured)) return configured;
  const workspaceRoot = resolveWorkspaceRoot(start);
  const fromWorkspace = path.resolve(workspaceRoot, configured);
  const cwd = path.resolve(start);
  // If the process already runs from the workspace root, both are identical.
  if (cwd === workspaceRoot) return fromWorkspace;
  return path.resolve(workspaceRoot, configured);
}

/** Creates the configured driver exactly once (selected by STORAGE_DRIVER only). */
export function createStorageDriver(config: {
  STORAGE_DRIVER: 'local' | 's3';
  STORAGE_LOCAL_ROOT: string;
  S3_ENDPOINT: string;
  S3_REGION: string;
  S3_ACCESS_KEY: string;
  S3_SECRET_KEY: string;
  S3_BUCKET: string;
  S3_FORCE_PATH_STYLE: boolean;
}): StorageDriver {
  if (config.STORAGE_DRIVER === 's3') {
    return new S3Driver({
      endpoint: config.S3_ENDPOINT,
      region: config.S3_REGION,
      accessKey: config.S3_ACCESS_KEY,
      secretKey: config.S3_SECRET_KEY,
      bucket: config.S3_BUCKET,
      forcePathStyle: config.S3_FORCE_PATH_STYLE,
    });
  }
  return new LocalDiskDriver(resolveLocalStorageRoot(config.STORAGE_LOCAL_ROOT));
}

/**
 * Thin injectable wrapper around the configured StorageDriver. API and worker
 * processes resolve the same driver from environment variables; switching
 * local ↔ MinIO is a config change with no code changes.
 */
@Injectable()
export class StorageService {
  constructor(@Inject(STORAGE_DRIVER) readonly driver: StorageDriver) {}

  get kind(): StorageDriver['kind'] {
    return this.driver.kind;
  }
}

export function storageDriverFactory(config: ConfigService<Env, true>): StorageDriver {
  return createStorageDriver({
    STORAGE_DRIVER: config.get('STORAGE_DRIVER', { infer: true }),
    STORAGE_LOCAL_ROOT: config.get('STORAGE_LOCAL_ROOT', { infer: true }),
    S3_ENDPOINT: config.get('S3_ENDPOINT', { infer: true }),
    S3_REGION: config.get('S3_REGION', { infer: true }),
    S3_ACCESS_KEY: config.get('S3_ACCESS_KEY', { infer: true }),
    S3_SECRET_KEY: config.get('S3_SECRET_KEY', { infer: true }),
    S3_BUCKET: config.get('S3_BUCKET', { infer: true }),
    S3_FORCE_PATH_STYLE: config.get('S3_FORCE_PATH_STYLE', { infer: true }),
  });
}

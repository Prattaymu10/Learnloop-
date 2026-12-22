import path from 'node:path';
import { config } from 'dotenv';

/** Repo root: this file lives in packages/db/{src,dist}/config.ts (three levels below root). */
export const REPO_ROOT = path.resolve(__dirname, '../../..');

// Single root .env shared by every package and app.
config({ path: path.join(REPO_ROOT, '.env'), quiet: true });

/**
 * App runtime connection: `learnloop_app` is a non-superuser role with no
 * BYPASSRLS, so every query is subject to Row-Level Security (FR-1.10).
 */
export const DEFAULT_DATABASE_URL =
  'postgresql://learnloop_app:learnloop_app@localhost:5432/learnloop';

/**
 * Owner connection used ONLY for migrations, seeds and admin scripts.
 * The API/worker/scheduler processes never receive this URL.
 */
export const DEFAULT_ADMIN_DATABASE_URL =
  'postgresql://learnloop:learnloop@localhost:5432/learnloop';

export function databaseUrl(): string {
  return process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL;
}

export function adminDatabaseUrl(): string {
  return process.env.DATABASE_ADMIN_URL ?? DEFAULT_ADMIN_DATABASE_URL;
}

export const migrationsFolder = path.resolve(__dirname, '../drizzle');

import path from 'node:path';
import { config } from 'dotenv';

/** Repo root: this file lives in packages/db/{src,dist}/config.ts (three levels below root). */
export const REPO_ROOT = path.resolve(__dirname, '../../..');

// Single root .env shared by every package and app.
config({ path: path.join(REPO_ROOT, '.env'), quiet: true });

export const DEFAULT_DATABASE_URL =
  'postgresql://learnloop:learnloop@localhost:5432/learnloop';

export function databaseUrl(): string {
  return process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL;
}

export const migrationsFolder = path.resolve(__dirname, '../drizzle');

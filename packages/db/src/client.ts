import { sql } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool, type PoolConfig } from 'pg';
import * as schema from './schema/index.js';

export type Database = NodePgDatabase<typeof schema>;
export type DatabaseTransaction = Parameters<Parameters<Database['transaction']>[0]>[0];

export interface DatabaseHandle {
  db: Database;
  pool: Pool;
  close: () => Promise<void>;
}

/** Creates a Drizzle client. `casing: 'snake_case'` matches drizzle.config.ts. */
export function createDb(connectionString: string, options: PoolConfig = {}): DatabaseHandle {
  const pool = new Pool({ connectionString, ...options });
  const db = drizzle(pool, { schema, casing: 'snake_case' });
  return { db, pool, close: () => pool.end() };
}

/**
 * Runs `fn` in a transaction scoped to one institution.
 *
 * Sets the `app.institution_id` GUC locally (transaction-scoped) so Postgres
 * Row-Level Security policies can filter every statement. RLS policies and the
 * non-superuser `learnloop_app` role are added in Phase 1 (Module 1, FR-1.10);
 * this helper is the single seam every tenant-scoped query must go through.
 */
export async function withTenant<T>(
  handle: DatabaseHandle,
  institutionId: string,
  fn: (tx: DatabaseTransaction) => Promise<T>,
): Promise<T> {
  return handle.db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.institution_id', ${institutionId}, true)`);
    return fn(tx);
  });
}

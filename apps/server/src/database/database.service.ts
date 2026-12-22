import { Inject, Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import type { DatabaseHandle, DatabaseTransaction } from '@learnloop/db';
import { sql } from 'drizzle-orm';
import { ClsService } from 'nestjs-cls';
import type { AppContextStore } from '../common/context/app-context';

export const DATABASE_HANDLE = Symbol('LEARNLOOP_DATABASE_HANDLE');

/**
 * Data access entry point for the API and workers (FR-1.10).
 *
 * The pool connects as `learnloop_app` (non-superuser, no BYPASSRLS). Every
 * tenant-scoped query MUST run inside `transaction()` / `withTenant()` /
 * `withUser()`, which set the transaction-local GUCs read by the RLS policies:
 *
 *   app.institution_id -> public.current_institution_id()
 *   app.user_id        -> public.current_user_id()
 *
 * Unset GUCs evaluate to NULL, so policies fail closed (zero rows).
 */
@Injectable()
export class DatabaseService implements OnModuleDestroy {
  private readonly logger = new Logger(DatabaseService.name);

  constructor(
    @Inject(DATABASE_HANDLE) private readonly handle: DatabaseHandle,
    private readonly cls: ClsService<AppContextStore>,
  ) {}

  /** Transaction scoped by the current request context (institution + user from CLS). */
  transaction<T>(fn: (tx: DatabaseTransaction) => Promise<T>): Promise<T> {
    return this.run(this.context('institutionId'), this.context('userId'), fn);
  }

  /** Explicit tenant scope for bootstrap/admin flows and background jobs. */
  withTenant<T>(institutionId: string, fn: (tx: DatabaseTransaction) => Promise<T>): Promise<T> {
    return this.run(institutionId, this.context('userId'), fn);
  }

  /** Explicit user scope for pre-tenant flows (signup, profile, refresh tokens). */
  withUser<T>(userId: string, fn: (tx: DatabaseTransaction) => Promise<T>): Promise<T> {
    return this.run(this.context('institutionId'), userId, fn);
  }

  /**
   * Explicit scope for both GUCs. Used when a request is authenticated but has no
   * active institution yet (institution switching, guardian linking) and by the
   * BullMQ worker where there is no CLS request context.
   */
  withContext<T>(
    institutionId: string | undefined,
    userId: string | undefined,
    fn: (tx: DatabaseTransaction) => Promise<T>,
  ): Promise<T> {
    return this.run(institutionId, userId, fn);
  }

  /** Readiness check: can we run a trivial query on the pooled connection? */
  async ping(): Promise<boolean> {
    try {
      await this.handle.pool.query('select 1');
      return true;
    } catch (error) {
      this.logger.debug(
        `Postgres ping failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.handle.close();
  }

  private context<K extends keyof AppContextStore>(key: K): string | undefined {
    try {
      return this.cls.get(key) ?? undefined;
    } catch {
      // Called outside an active CLS context (bootstrap scripts, some jobs).
      return undefined;
    }
  }

  private run<T>(
    institutionId: string | undefined,
    userId: string | undefined,
    fn: (tx: DatabaseTransaction) => Promise<T>,
  ): Promise<T> {
    return this.handle.db.transaction(async (tx) => {
      // set_config(..., is_local=true) is transaction-scoped: it cannot leak across
      // pooled connections once the transaction commits or rolls back.
      await tx.execute(
        sql`select set_config('app.institution_id', ${institutionId ?? ''}, true), set_config('app.user_id', ${userId ?? ''}, true)`,
      );
      return fn(tx);
    });
  }
}

import type { ClsStore } from 'nestjs-cls';

/**
 * Per-request context stored in nestjs-cls (AsyncLocalStorage).
 *
 * `correlationId` follows a request into jobs and socket events (Phase 9).
 * `userId` and `institutionId` are populated by auth guards after token
 * verification — never from client-supplied headers — and are read by
 * DatabaseService to set the RLS GUCs (`app.user_id`, `app.institution_id`).
 */
export interface AppContextStore extends ClsStore {
  correlationId: string;
  userId?: string;
  institutionId?: string;
}

export const CORRELATION_ID_HEADER = 'x-correlation-id';

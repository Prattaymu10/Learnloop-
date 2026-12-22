import { Inject, Injectable } from '@nestjs/common';
import { auditLogs, type DatabaseTransaction } from '@learnloop/db';
import { ClsService } from 'nestjs-cls';
import type { AppContextStore } from '../common/context/app-context';
import { DatabaseService } from '../database/database.service';

export interface AuditEventInput {
  institutionId?: string | null;
  /** The real authenticated user (platform admin when impersonating). */
  actorUserId?: string | null;
  /** The effective user when acting through impersonation; otherwise omitted. */
  impersonatedUserId?: string | null;
  action: string;
  entityType?: string | null;
  entityId?: string | null;
  metadata?: Record<string, unknown>;
  ip?: string | null;
  userAgent?: string | null;
  correlationId?: string | null;
}

export interface RecordedAuditEvent {
  id: string;
  createdAt: Date;
}

/**
 * Minimal append-only audit writer (FR-1.11). Phase 8 extends the schema with
 * hash chaining and adds the remaining event producers; impersonation start and
 * end already record both identities here in the same transaction as the
 * session state change.
 */
@Injectable()
export class AuditService {
  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    private readonly cls: ClsService<AppContextStore>,
  ) {}

  async record(
    event: AuditEventInput,
    tx?: DatabaseTransaction,
  ): Promise<RecordedAuditEvent> {
    const values = {
      institutionId: event.institutionId ?? null,
      actorUserId: event.actorUserId ?? null,
      impersonatedUserId: event.impersonatedUserId ?? null,
      action: event.action,
      entityType: event.entityType ?? null,
      entityId: event.entityId ?? null,
      metadata: event.metadata ?? {},
      ip: event.ip ?? null,
      userAgent: event.userAgent?.slice(0, 512) ?? null,
      correlationId: event.correlationId ?? this.correlationId(),
    };

    if (tx) return this.insert(tx, values);
    return this.db.withContext(
      event.institutionId ?? undefined,
      event.actorUserId ?? undefined,
      (transaction) => this.insert(transaction, values),
    );
  }

  private async insert(
    tx: DatabaseTransaction,
    values: typeof auditLogs.$inferInsert,
  ): Promise<RecordedAuditEvent> {
    const [row] = await tx
      .insert(auditLogs)
      .values(values)
      .returning({ id: auditLogs.id, createdAt: auditLogs.createdAt });
    return row;
  }

  private correlationId(): string | undefined {
    try {
      return this.cls.get('correlationId');
    } catch {
      return undefined;
    }
  }
}

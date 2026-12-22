import { sql } from 'drizzle-orm';
import {
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { institutions, users } from './tenancy.js';

/**
 * Operator access + audit trail (FR-1.11). Extended with hash chaining and
 * broader event coverage in Phase 8; the columns here already record both
 * identities for impersonated actions:
 *  - `actor_user_id`        the authenticated human (the platform admin when
 *                           acting through an impersonation session)
 *  - `impersonated_user_id` the user the action was executed as, when different
 */

export const impersonationSessions = pgTable(
  'impersonation_sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    institutionId: uuid('institution_id')
      .notNull()
      .references(() => institutions.id, { onDelete: 'cascade' }),
    /** Platform admin who initiated the support session. */
    impersonatorUserId: uuid('impersonator_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** Effective user whose membership permissions are carried by the token. */
    targetUserId: uuid('target_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    reason: text('reason').notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    /** Hard 30-minute expiry; tokens minted for this session cannot outlive it. */
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    ip: text('ip'),
    userAgent: text('user_agent'),
  },
  (t) => [
    index('impersonation_sessions_institution_idx').on(t.institutionId),
    index('impersonation_sessions_impersonator_idx').on(t.impersonatorUserId),
    index('impersonation_sessions_target_idx').on(t.targetUserId),
    index('impersonation_sessions_expires_idx').on(t.expiresAt),
  ],
);

export const auditLogs = pgTable(
  'audit_logs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** null for platform-level events not tied to a tenant */
    institutionId: uuid('institution_id').references(() => institutions.id, {
      onDelete: 'set null',
    }),
    /** The real authenticated user performing the action. */
    actorUserId: uuid('actor_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    /** Set when the action was executed while impersonating another user. */
    impersonatedUserId: uuid('impersonated_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    action: text('action').notNull(),
    entityType: text('entity_type'),
    entityId: uuid('entity_id'),
    metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    ip: text('ip'),
    userAgent: text('user_agent'),
    correlationId: text('correlation_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('audit_logs_institution_created_idx').on(t.institutionId, t.createdAt),
    index('audit_logs_actor_created_idx').on(t.actorUserId, t.createdAt),
    index('audit_logs_impersonated_created_idx').on(t.impersonatedUserId, t.createdAt),
    index('audit_logs_action_created_idx').on(t.action, t.createdAt),
  ],
);

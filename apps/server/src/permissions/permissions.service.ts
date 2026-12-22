import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { memberships, rolePermissions, roles } from '@learnloop/db';
import type { AccessScope } from '@learnloop/shared';
import { and, eq } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { DatabaseService } from '../database/database.service';
import { RedisService } from '../redis/redis.service';
import type { PolicySubject } from './policy.types';

/** Pub/sub channel used to invalidate cached permission resolutions (FR-1.7). */
export const PERMISSION_INVALIDATION_CHANNEL = 'learnloop:permissions:invalidate';
export const PERMISSION_CACHE_TTL_SECONDS = 300;

const KEY_PREFIX = 'learnloop:perm';

type InvalidationMessage =
  | { type: 'subject'; institutionId: string; userId: string }
  | { type: 'scopes'; institutionId: string; roleId: string }
  | { type: 'institution'; institutionId: string };

interface CachedSubjectRecord {
  roleId: string;
  role: string;
  branchScope: string[] | null;
}

interface CachedScopesRecord {
  scopes: Record<string, string>;
}

/**
 * Resolves and caches effective permissions per `(user, institution)` (FR-1.7).
 *
 * Two Redis entries keep invalidation cheap and precise:
 *  - `learnloop:perm:sub:{institution}:{user}`    -> membership role + branch scope
 *  - `learnloop:perm:scope:{institution}:{role}`  -> role -> permissionKey -> AccessScope
 *
 * A `role_permissions` edit only needs to clear the role's scope entry; other
 * API instances drop it through the pub/sub invalidation channel. Redis is
 * treated as an optimisation: if it is unreachable the database remains the
 * source of truth and permission checks stay correct (fail-safe, not fail-open).
 */
@Injectable()
export class PermissionsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PermissionsService.name);
  private subscriber?: Redis;

  constructor(
    private readonly db: DatabaseService,
    private readonly redis: RedisService,
  ) {}

  onModuleInit(): void {
    void this.startSubscriber();
  }

  async onModuleDestroy(): Promise<void> {
    const subscriber = this.subscriber;
    this.subscriber = undefined;
    if (!subscriber) return;
    try {
      await subscriber.unsubscribe(PERMISSION_INVALIDATION_CHANNEL);
    } catch {
      // ignore shutdown cleanup failures
    }
    subscriber.disconnect();
  }

  /** Cache key for a user's resolved membership subject in an institution. */
  subjectKey(institutionId: string, userId: string): string {
    return `${KEY_PREFIX}:sub:${institutionId}:${userId}`;
  }

  /** Cache key for a role's permission grants in an institution. */
  scopesKey(institutionId: string, roleId: string): string {
    return `${KEY_PREFIX}:scope:${institutionId}:${roleId}`;
  }

  /**
   * Returns the effective subject for `(userId, institutionId)`, or null when
   * the user has no active membership. Cached values are validated lazily via
   * the two cache entries above.
   */
  async getSubject(userId: string, institutionId: string): Promise<PolicySubject | null> {
    const sKey = this.subjectKey(institutionId, userId);
    let record = await this.readJson<CachedSubjectRecord>(sKey);
    if (!record) {
      record = await this.loadSubjectRecord(userId, institutionId);
      if (!record) return null;
      await this.writeJson(sKey, record);
    }

    const roleKey = this.scopesKey(institutionId, record.roleId);
    let scopesRecord = await this.readJson<CachedScopesRecord>(roleKey);
    if (!scopesRecord) {
      const scopes = await this.loadRoleScopes(institutionId, userId, record.roleId);
      scopesRecord = { scopes };
      await this.writeJson(roleKey, scopesRecord);
    }

    return {
      userId,
      institutionId,
      role: record.role,
      scopes: scopesRecord.scopes,
      branchScope: record.branchScope,
    };
  }

  /** Invalidates one user's membership/role cache entry (membership changed). */
  async invalidateSubject(userId: string, institutionId: string): Promise<void> {
    await this.deleteKey(this.subjectKey(institutionId, userId));
    await this.publish({ type: 'subject', institutionId, userId });
  }

  /** Invalidates a role's cached permission scopes (role permissions changed). */
  async invalidateRole(institutionId: string, roleId: string): Promise<void> {
    await this.deleteKey(this.scopesKey(institutionId, roleId));
    await this.publish({ type: 'scopes', institutionId, roleId });
  }

  /** Flushes every cached permission entry for an institution. */
  async invalidateInstitution(institutionId: string): Promise<void> {
    await this.deleteInstitutionKeys(institutionId);
    await this.publish({ type: 'institution', institutionId });
  }

  // --- Redis helpers (best-effort: fall back to Postgres on any error) ---------------

  private async readJson<T>(key: string): Promise<T | null> {
    try {
      const client = await this.redis.getReadyClient();
      const raw = await client.get(key);
      return raw ? (JSON.parse(raw) as T) : null;
    } catch (error) {
      this.logger.debug(
        `Permission cache read failed for ${key}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  private async writeJson(key: string, value: unknown): Promise<void> {
    try {
      const client = await this.redis.getReadyClient();
      await client.set(key, JSON.stringify(value), 'EX', PERMISSION_CACHE_TTL_SECONDS);
    } catch (error) {
      this.logger.debug(
        `Permission cache write failed for ${key}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private async deleteKey(key: string): Promise<void> {
    try {
      const client = await this.redis.getReadyClient();
      await client.del(key);
    } catch (error) {
      this.logger.debug(
        `Permission cache delete failed for ${key}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private async publish(message: InvalidationMessage): Promise<void> {
    try {
      const client = await this.redis.getReadyClient();
      await client.publish(PERMISSION_INVALIDATION_CHANNEL, JSON.stringify(message));
    } catch (error) {
      this.logger.debug(
        `Permission invalidation publish failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private async deleteInstitutionKeys(institutionId: string): Promise<void> {
    try {
      const client = await this.redis.getReadyClient();
      const patterns = [
        `${KEY_PREFIX}:sub:${institutionId}:*`,
        `${KEY_PREFIX}:scope:${institutionId}:*`,
      ];
      for (const pattern of patterns) {
        let cursor = '0';
        do {
          const [next, keys] = await client.scan(cursor, 'MATCH', pattern, 'COUNT', 100);
          cursor = next;
          if (keys.length > 0) await client.del(...keys);
        } while (cursor !== '0');
      }
    } catch (error) {
      this.logger.debug(
        `Permission institution cache flush failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private async startSubscriber(): Promise<void> {
    try {
      const subscriber = this.redis.getClient().duplicate({
        lazyConnect: true,
        enableOfflineQueue: true,
      });
      subscriber.on('error', (error: Error) => {
        this.logger.debug(`Permission subscriber issue: ${error.message}`);
      });
      subscriber.on('message', (channel: string, payload: string) => {
        if (channel !== PERMISSION_INVALIDATION_CHANNEL) return;
        void this.applyInvalidation(payload);
      });
      this.subscriber = subscriber;
      await subscriber.connect();
      await subscriber.subscribe(PERMISSION_INVALIDATION_CHANNEL);
    } catch (error) {
      this.logger.warn(
        `Permission pub/sub subscriber unavailable; cache invalidation will rely on direct deletes: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private async applyInvalidation(payload: string): Promise<void> {
    try {
      const message = JSON.parse(payload) as InvalidationMessage;
      if (message.type === 'subject') {
        await this.deleteKey(this.subjectKey(message.institutionId, message.userId));
      } else if (message.type === 'scopes') {
        await this.deleteKey(this.scopesKey(message.institutionId, message.roleId));
      } else if (message.type === 'institution') {
        await this.deleteInstitutionKeys(message.institutionId);
      }
    } catch {
      // Ignore malformed messages from unrelated publishers.
    }
  }

  // --- Database source of truth ---------------------------------------------------------

  private async loadSubjectRecord(
    userId: string,
    institutionId: string,
  ): Promise<CachedSubjectRecord | null> {
    const rows = await this.db.withContext(institutionId, userId, (tx) =>
      tx
        .select({
          roleId: roles.id,
          roleKey: roles.key,
          status: memberships.status,
          branchScope: memberships.branchScope,
        })
        .from(memberships)
        .innerJoin(roles, eq(roles.id, memberships.roleId))
        .where(
          and(eq(memberships.institutionId, institutionId), eq(memberships.userId, userId)),
        )
        .limit(1),
    );
    const row = rows[0];
    if (!row || row.status !== 'active') return null;
    return {
      roleId: row.roleId,
      role: row.roleKey,
      branchScope: row.branchScope ?? null,
    };
  }

  private async loadRoleScopes(
    institutionId: string,
    userId: string,
    roleId: string,
  ): Promise<Record<string, string>> {
    const grants = await this.db.withContext(institutionId, userId, (tx) =>
      tx
        .select({
          permissionKey: rolePermissions.permissionKey,
          scope: rolePermissions.scope,
        })
        .from(rolePermissions)
        .where(eq(rolePermissions.roleId, roleId)),
    );
    const scopes: Record<string, string> = {};
    for (const grant of grants) {
      scopes[grant.permissionKey] = grant.scope as AccessScope;
    }
    return scopes;
  }
}

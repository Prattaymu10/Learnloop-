import { randomBytes, randomUUID } from 'node:crypto';
import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { DatabaseTransaction } from '@learnloop/db';
import { branches, institutions, memberships, rolePermissions, roles, users } from '@learnloop/db';
import {
  DEFAULT_ROLE_PERMISSIONS,
  ROLE_DEFINITIONS,
  SYSTEM_ROLES,
  type AccessScope,
  type SystemRole,
} from '@learnloop/shared';
import { and, eq, sql } from 'drizzle-orm';
import { TotpService } from '../auth/totp.service';
import type { MyInstitution } from '../auth/auth.service';
import { isUniqueViolation, pgErrorInfo } from '../common/pg-errors';
import { DatabaseService } from '../database/database.service';
import type {
  CreateBranchInput,
  CreateInstitutionInput,
  UpdateInstitutionInput,
} from './institutions.schemas';

const INSTITUTION_ROLE_KEYS = SYSTEM_ROLES.filter(
  (key) => ROLE_DEFINITIONS[key].institutionScoped,
);

export interface InstitutionBranch {
  id: string;
  name: string;
  code: string;
  createdAt: Date;
}

export interface CreatedInstitution {
  institution: {
    id: string;
    name: string;
    slug: string;
    timezone: string;
    plan: string;
    requireAdmin2fa: boolean;
  };
  branch: InstitutionBranch;
  membership: { role: 'owner'; status: 'active' };
}

export interface InstitutionMember {
  membershipId: string;
  userId: string;
  fullName: string;
  email: string | null;
  phone: string | null;
  role: string;
  status: string;
  branchScope: string[] | null;
  createdAt: Date;
}

/** Returns a URL-safe slug base derived from the institution name. */
export function slugifyInstitutionName(name: string): string {
  const slug = name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  return slug.length >= 3 ? slug : 'institution';
}

@Injectable()
export class InstitutionsService {
  constructor(
    private readonly db: DatabaseService,
    private readonly totp: TotpService,
  ) {}

  /**
   * FR-1.4 owner bootstrap: creates the institution, its default branch, seeds
   * the institution's system roles + permission scopes from @learnloop/shared,
   * and makes the creator an active owner. Runs inside a tenant-scoped
   * transaction for the brand-new institution id so RLS WITH CHECK passes.
   */
  async create(userId: string, input: CreateInstitutionInput): Promise<CreatedInstitution> {
    const requestedSlug = input.slug;
    const baseSlug = slugifyInstitutionName(input.name);
    const maxAttempts = requestedSlug ? 1 : 5;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const institutionId = randomUUID();
      const slug = requestedSlug ?? `${baseSlug}-${randomBytes(3).toString('hex')}`;
      const branchName = input.branchName ?? 'Main Campus';
      const branchCode = input.branchCode ?? 'MAIN';

      try {
        return await this.db.withContext(institutionId, userId, async (tx) => {
          await tx.insert(institutions).values({
            id: institutionId,
            name: input.name,
            slug,
            timezone: input.timezone,
            plan: 'starter',
            requireAdmin2fa: false,
          });

          const [branch] = await tx
            .insert(branches)
            .values({ institutionId, name: branchName, code: branchCode })
            .returning({
              id: branches.id,
              name: branches.name,
              code: branches.code,
              createdAt: branches.createdAt,
            });

          const roleMap = await this.seedSystemRoles(tx, institutionId);
          const ownerRoleId = roleMap.get('owner');
          if (!ownerRoleId) {
            throw new Error('Owner role was not seeded for the new institution');
          }

          await tx.insert(memberships).values({
            institutionId,
            userId,
            roleId: ownerRoleId,
            status: 'active',
          });

          return {
            institution: {
              id: institutionId,
              name: input.name,
              slug,
              timezone: input.timezone,
              plan: 'starter',
              requireAdmin2fa: false,
            },
            branch,
            membership: { role: 'owner' as const, status: 'active' as const },
          };
        });
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
        const { constraint } = pgErrorInfo(error);
        if (constraint?.includes('slug')) {
          if (requestedSlug) {
            throw new ConflictException('Institution slug is already taken');
          }
          continue; // generated slug collided: retry with a fresh suffix
        }
        throw new ConflictException('An institution with these details already exists');
      }
    }
    throw new ConflictException('Could not allocate a unique institution slug; please retry');
  }

  /** Institutions the authenticated user belongs to (FR-1.4 switcher list). */
  async listForUser(userId: string): Promise<MyInstitution[]> {
    const result = await this.db.withContext(undefined, userId, (tx) =>
      tx.execute(sql`select * from auth_list_my_institutions()`),
    );
    return result.rows.map((row) => {
      const record = row as Record<string, unknown>;
      return {
        id: String(record.institution_id),
        name: String(record.institution_name),
        slug: String(record.institution_slug),
        timezone: String(record.institution_timezone),
        plan: String(record.institution_plan),
        requireAdmin2fa: Boolean(record.require_admin_2fa),
        role: String(record.role_key),
        status: String(record.membership_status),
        branchScope: Array.isArray(record.branch_scope)
          ? (record.branch_scope as string[])
          : null,
      };
    });
  }

  async getCurrent(institutionId: string) {
    return this.db.withContext(institutionId, undefined, async (tx) => {
      const rows = await tx
        .select({
          id: institutions.id,
          name: institutions.name,
          slug: institutions.slug,
          timezone: institutions.timezone,
          plan: institutions.plan,
          requireAdmin2fa: institutions.requireAdmin2fa,
          storageQuotaBytes: institutions.storageQuotaBytes,
          storageUsedBytes: institutions.storageUsedBytes,
          storageReservedBytes: institutions.storageReservedBytes,
          createdAt: institutions.createdAt,
        })
        .from(institutions)
        .where(eq(institutions.id, institutionId))
        .limit(1);
      const institution = rows[0];
      if (!institution) throw new NotFoundException('Institution not found');

      const branchRows = await tx
        .select({
          id: branches.id,
          name: branches.name,
          code: branches.code,
          createdAt: branches.createdAt,
        })
        .from(branches)
        .where(eq(branches.institutionId, institutionId))
        .orderBy(branches.name);
      return { institution, branches: branchRows };
    });
  }

  async update(
    institutionId: string,
    userId: string,
    input: UpdateInstitutionInput,
  ) {
    if (input.requireAdmin2fa === true && !(await this.totp.isEnabled(userId))) {
      throw new ForbiddenException({
        title: 'Forbidden',
        detail:
          'Enable two-factor authentication on your account before requiring it for this institution.',
        code: 'two_factor_required',
      });
    }

    return this.db.withContext(institutionId, userId, async (tx) => {
      const patch: Record<string, unknown> = { updatedAt: new Date() };
      if (input.name !== undefined) patch.name = input.name;
      if (input.timezone !== undefined) patch.timezone = input.timezone;
      if (input.requireAdmin2fa !== undefined) patch.requireAdmin2fa = input.requireAdmin2fa;

      const rows = await tx
        .update(institutions)
        .set(patch)
        .where(eq(institutions.id, institutionId))
        .returning({
          id: institutions.id,
          name: institutions.name,
          slug: institutions.slug,
          timezone: institutions.timezone,
          plan: institutions.plan,
          requireAdmin2fa: institutions.requireAdmin2fa,
        });
      if (!rows[0]) throw new NotFoundException('Institution not found');
      return rows[0];
    });
  }

  async listMembers(institutionId: string): Promise<InstitutionMember[]> {
    return this.db.withContext(institutionId, undefined, (tx) =>
      tx
        .select({
          membershipId: memberships.id,
          userId: users.id,
          fullName: users.fullName,
          email: users.email,
          phone: users.phone,
          role: roles.key,
          status: memberships.status,
          branchScope: memberships.branchScope,
          createdAt: memberships.createdAt,
        })
        .from(memberships)
        .innerJoin(users, eq(users.id, memberships.userId))
        .innerJoin(roles, eq(roles.id, memberships.roleId))
        .where(eq(memberships.institutionId, institutionId))
        .orderBy(users.fullName),
    );
  }

  async listBranches(institutionId: string): Promise<InstitutionBranch[]> {
    return this.db.withContext(institutionId, undefined, (tx) =>
      tx
        .select({
          id: branches.id,
          name: branches.name,
          code: branches.code,
          createdAt: branches.createdAt,
        })
        .from(branches)
        .where(eq(branches.institutionId, institutionId))
        .orderBy(branches.name),
    );
  }

  async createBranch(
    institutionId: string,
    input: CreateBranchInput,
  ): Promise<InstitutionBranch> {
    try {
      return await this.db.withContext(institutionId, undefined, async (tx) => {
        const existing = await tx
          .select({ id: branches.id })
          .from(branches)
          .where(
            and(eq(branches.institutionId, institutionId), eq(branches.code, input.code)),
          )
          .limit(1);
        if (existing[0]) {
          throw new ConflictException(`Branch code ${input.code} already exists`);
        }
        const [branch] = await tx
          .insert(branches)
          .values({ institutionId, name: input.name, code: input.code })
          .returning({
            id: branches.id,
            name: branches.name,
            code: branches.code,
            createdAt: branches.createdAt,
          });
        return branch;
      });
    } catch (error) {
      if (error instanceof ConflictException) throw error;
      if (isUniqueViolation(error)) {
        throw new ConflictException(`Branch code ${input.code} already exists`);
      }
      throw error;
    }
  }

  /**
   * Seeds the 7 institution-scoped system roles (super_admin is platform-level)
   * and their default permission scopes from @learnloop/shared. Idempotent.
   */
  async seedSystemRoles(
    tx: DatabaseTransaction,
    institutionId: string,
  ): Promise<Map<SystemRole, string>> {
    await tx
      .insert(roles)
      .values(
        INSTITUTION_ROLE_KEYS.map((key) => ({
          institutionId,
          key,
          name: ROLE_DEFINITIONS[key].name,
          description: ROLE_DEFINITIONS[key].description,
          isSystem: true,
        })),
      )
      .onConflictDoNothing();

    const roleRows = await tx
      .select({ id: roles.id, key: roles.key })
      .from(roles)
      .where(eq(roles.institutionId, institutionId));
    const roleMap = new Map<SystemRole, string>();
    for (const row of roleRows) {
      roleMap.set(row.key as SystemRole, row.id);
    }

    const grants: Array<{ roleId: string; permissionKey: string; scope: AccessScope }> = [];
    for (const roleKey of INSTITUTION_ROLE_KEYS) {
      const roleId = roleMap.get(roleKey);
      if (!roleId) continue;
      const matrix = DEFAULT_ROLE_PERMISSIONS[roleKey];
      for (const [permissionKey, scope] of Object.entries(matrix)) {
        if (scope) {
          grants.push({ roleId, permissionKey, scope: scope as AccessScope });
        }
      }
    }
    if (grants.length > 0) {
      await tx.insert(rolePermissions).values(grants).onConflictDoNothing();
    }
    return roleMap;
  }
}

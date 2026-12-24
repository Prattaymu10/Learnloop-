import {
  bigint,
  boolean,
  date,
  index,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import type { AccessScope } from '@learnloop/shared';

/**
 * Tenancy & access tables (LearnLoop §13.1).
 *
 * Conventions:
 *  - every tenant-owned table carries `institution_id` and is indexed with it first
 *  - ids are UUID v4; timestamps are timestamptz stored in UTC
 *  - Row-Level Security policies land in Phase 1 (Module 1)
 */

export type InstitutionPlan = 'starter' | 'growth' | 'enterprise';
export type MembershipStatus = 'active' | 'invited' | 'suspended';

export const institutions = pgTable('institutions', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  slug: text('slug').notNull().unique(),
  timezone: text('timezone').notNull().default('Asia/Dhaka'),
  plan: text('plan').$type<InstitutionPlan>().notNull().default('starter'),
  storageQuotaBytes: text('storage_quota_bytes').notNull().default('5368709120'), // 5 GiB, kept as text to avoid bigint parsing
  /** Quota accounting (Phase 2): consumed bytes of clean blobs + active reservations. */
  storageUsedBytes: bigint('storage_used_bytes', { mode: 'number' }).notNull().default(0),
  storageReservedBytes: bigint('storage_reserved_bytes', { mode: 'number' })
    .notNull()
    .default(0),
  /** Institution policy (FR-1.3): require TOTP 2FA for owner/admin/accountant. */
  requireAdmin2fa: boolean('require_admin_2fa').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

export const branches = pgTable(
  'branches',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    institutionId: uuid('institution_id')
      .notNull()
      .references(() => institutions.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    code: text('code').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('branches_institution_code_uq').on(t.institutionId, t.code)],
);

/**
 * Users are global identities: one person can belong to several institutions
 * through memberships. Parents may have no email, hence nullable email/phone.
 */
export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    email: text('email').unique(),
    phone: text('phone').unique(),
    passwordHash: text('password_hash'),
    fullName: text('full_name').notNull(),
    dateOfBirth: date('date_of_birth', { mode: 'string' }),
    guardianConsentAt: timestamp('guardian_consent_at', { withTimezone: true }),
    isPlatformAdmin: boolean('is_platform_admin').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [index('users_phone_idx').on(t.phone)],
);

export const roles = pgTable(
  'roles',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    institutionId: uuid('institution_id')
      .notNull()
      .references(() => institutions.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    name: text('name').notNull(),
    description: text('description'),
    isSystem: boolean('is_system').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('roles_institution_key_uq').on(t.institutionId, t.key)],
);

/** Global catalogue of permission keys (see @learnloop/shared PERMISSIONS). */
export const permissions = pgTable('permissions', {
  key: text('key').primaryKey(),
  description: text('description').notNull(),
});

export const rolePermissions = pgTable(
  'role_permissions',
  {
    roleId: uuid('role_id')
      .notNull()
      .references(() => roles.id, { onDelete: 'cascade' }),
    permissionKey: text('permission_key')
      .notNull()
      .references(() => permissions.key, { onDelete: 'cascade' }),
    /** ABAC scope qualifier, e.g. own_sections / enrolled / child_published */
    scope: text('scope').$type<AccessScope>().notNull().default('all'),
  },
  (t) => [primaryKey({ columns: [t.roleId, t.permissionKey] })],
);

export const memberships = pgTable(
  'memberships',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    institutionId: uuid('institution_id')
      .notNull()
      .references(() => institutions.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    roleId: uuid('role_id')
      .notNull()
      .references(() => roles.id, { onDelete: 'restrict' }),
    /** null = institution-wide; otherwise the membership is limited to these branches */
    branchScope: uuid('branch_scope').array(),
    status: text('status').$type<MembershipStatus>().notNull().default('active'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    uniqueIndex('memberships_institution_user_uq').on(t.institutionId, t.userId),
    index('memberships_institution_role_idx').on(t.institutionId, t.roleId),
    index('memberships_user_idx').on(t.userId),
  ],
);

/**
 * Per-student guardian link code (FR-1.6): a short-lived, rotatable code a
 * student shares with a parent/guardian. Only the HMAC hash is stored; the
 * redemption path is a narrow SECURITY DEFINER function because the guardian
 * is not yet a member of the institution.
 */
export const studentLinkCodes = pgTable(
  'student_link_codes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    institutionId: uuid('institution_id')
      .notNull()
      .references(() => institutions.id, { onDelete: 'cascade' }),
    studentUserId: uuid('student_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    codeHash: text('code_hash').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdByUserId: uuid('created_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    rotatedAt: timestamp('rotated_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('student_link_codes_student_uq').on(t.studentUserId),
    uniqueIndex('student_link_codes_code_hash_uq').on(t.codeHash),
    index('student_link_codes_institution_idx').on(t.institutionId),
  ],
);

/** A guardian may have several children and a child several guardians. */
export const guardianLinks = pgTable(
  'guardian_links',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    institutionId: uuid('institution_id')
      .notNull()
      .references(() => institutions.id, { onDelete: 'cascade' }),
    guardianUserId: uuid('guardian_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    studentUserId: uuid('student_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    relationship: text('relationship').notNull().default('guardian'),
    status: text('status').$type<'active' | 'revoked'>().notNull().default('active'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('guardian_links_guardian_student_uq').on(t.guardianUserId, t.studentUserId),
    index('guardian_links_institution_student_idx').on(t.institutionId, t.studentUserId),
  ],
);

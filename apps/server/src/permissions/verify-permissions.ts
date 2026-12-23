import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { NestFactory } from '@nestjs/core';
import {
  createDb,
  exams,
  grades,
  sections,
  visibleGradesWhere,
  visibleSectionsWhere,
} from '@learnloop/db';
import { and, eq } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { AppModule } from '../app.module';
import { DatabaseService } from '../database/database.service';
import { PERMISSION_INVALIDATION_CHANNEL, PermissionsService } from './permissions.service';
import { PolicyService } from './policy.service';
import type { PolicyAction, PolicyResource, PolicySubject } from './policy.types';

/**
 * End-to-end verification of Phase 1 Step 4 (FR-1.7-1.10) against real
 * Postgres (RLS app role) and Redis:
 *
 *   pnpm build && pnpm --filter @learnloop/server verify:permissions
 *
 * Covers:
 *  - `@RequirePermission` global guard over endpoint x role combinations
 *  - Redis permission cache per (user, institution) + pub/sub invalidation
 *  - `PolicyService.can(user, action, resource, now)` relationship/branch/time rules
 *  - `visibleSectionsWhere` / `visibleGradesWhere` SQL visibility fragments
 *  - RLS fail-closed behaviour of the new assessment tables
 */

interface ApiResult {
  status: number;
  body: any;
  text: string;
  headers: Headers;
  refreshCookie?: string;
}

const suffix = randomUUID().slice(0, 8);
const createdInstitutionIds: string[] = [];
const createdUserIds: string[] = [];
const createdEmails: string[] = [];
let passed = 0;

function check(name: string, condition: boolean, detail?: unknown): void {
  if (!condition) {
    throw new Error(
      `FAILED: ${name}${detail === undefined ? '' : ` -> ${JSON.stringify(detail)}`}`,
    );
  }
  passed += 1;
  console.log(`  ok  ${name}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomDigits(length: number): string {
  return Array.from({ length }, () => Math.floor(Math.random() * 10)).join('');
}

function uniquePhone(): string {
  return `+88016${randomDigits(6)}`;
}

async function scanKeys(redis: Redis, pattern: string): Promise<string[]> {
  const keys: string[] = [];
  let cursor = '0';
  do {
    const [next, batch] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 200);
    cursor = next;
    keys.push(...batch);
  } while (cursor !== '0');
  return keys;
}

async function main(): Promise<void> {
  const app = await NestFactory.create(AppModule, { logger: ['error'] });
  app.setGlobalPrefix('api/v1');
  await app.listen(0, '127.0.0.1');
  const server = app.getHttpServer() as { address?: () => { port?: number } | string | null };
  const address = server.address?.();
  const port = address && typeof address === 'object' ? address.port : undefined;
  if (!port) throw new Error('Could not determine the verification server port');
  const base = `http://127.0.0.1:${port}/api/v1`;

  const adminUrl =
    process.env.DATABASE_ADMIN_URL ?? 'postgresql://learnloop:learnloop@localhost:5432/learnloop';
  const redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379';
  const adminDb = createDb(adminUrl, { max: 2 });
  const redis = new Redis(redisUrl);

  const permissions = app.get(PermissionsService);
  const policy = app.get(PolicyService);
  const db = app.get(DatabaseService);

  async function call(
    method: string,
    path: string,
    options: { body?: unknown; token?: string; cookie?: string } = {},
  ): Promise<ApiResult> {
    const headers: Record<string, string> = {};
    let body: string | undefined;
    if (options.body !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(options.body);
    }
    if (options.token) headers.authorization = `Bearer ${options.token}`;
    if (options.cookie) headers.cookie = `learnloop_refresh=${options.cookie}`;
    const response = await fetch(`${base}${path}`, { method, headers, body, redirect: 'manual' });
    const text = await response.text();
    let parsed: any;
    try {
      parsed = text ? JSON.parse(text) : undefined;
    } catch {
      parsed = text;
    }
    let refreshCookie: string | undefined;
    for (const raw of response.headers.getSetCookie()) {
      const match = /^learnloop_refresh=([^;]*)/.exec(raw);
      if (match) refreshCookie = match[1] === '' ? undefined : match[1];
    }
    return { status: response.status, body: parsed, text, headers: response.headers, refreshCookie };
  }

  async function clearRateLimits(): Promise<void> {
    const keys = await scanKeys(redis, 'learnloop:rl:*');
    if (keys.length > 0) await redis.del(...keys);
  }

  async function signup(
    fullName: string,
    prefix: string,
  ): Promise<{ userId: string; token: string; cookie?: string; email: string }> {
    const email = `${prefix}-${suffix}@learnloop.test`;
    createdEmails.push(email);
    const response = await call('POST', '/auth/signup', {
      body: {
        fullName,
        email,
        password: 'Str0ng-pass-verify!',
        dateOfBirth: '1990-01-01',
      },
    });
    if (response.status !== 201 || !response.body?.accessToken) {
      throw new Error(`signup ${prefix} failed: ${JSON.stringify(response.body)}`);
    }
    createdUserIds.push(response.body.user.id);
    return {
      userId: response.body.user.id,
      token: response.body.accessToken,
      cookie: response.refreshCookie,
      email,
    };
  }

  async function switchTo(
    accessToken: string,
    cookie: string | undefined,
    institutionId: string,
  ): Promise<string> {
    const response = await call('POST', '/auth/switch-institution', {
      token: accessToken,
      cookie,
      body: { institutionId },
    });
    if (response.status !== 200 || !response.body?.accessToken) {
      throw new Error(`switch-institution failed: ${JSON.stringify(response.body)}`);
    }
    return response.body.accessToken as string;
  }

  async function requireSubject(
    label: string,
    userId: string,
    institutionId: string,
  ): Promise<PolicySubject> {
    const subject = await permissions.getSubject(userId, institutionId);
    if (!subject) throw new Error(`Expected an active policy subject for ${label}`);
    return subject;
  }

  async function boolCan(
    subject: PolicySubject,
    action: PolicyAction,
    resource: PolicyResource,
    now?: Date,
  ): Promise<boolean> {
    return policy.can(subject, action, resource, now ?? new Date());
  }

  async function evaluate(
    subject: PolicySubject,
    action: PolicyAction,
    resource: PolicyResource,
    now?: Date,
  ) {
    return policy.evaluate(subject, action, resource, now ?? new Date());
  }

  try {
    await clearRateLimits();
    console.log('\nPermissions & ABAC verification:');

    // --- 1. Owner bootstrap, institution, branch, and role fixtures ----------------
    const owner = await signup('Owner Permissions', 'perm-owner');
    const createInstitution = await call('POST', '/institutions', {
      token: owner.token,
      body: { name: `Permissions Academy ${suffix}`, timezone: 'Asia/Dhaka' },
    });
    const instA = String(createInstitution.body?.institution?.id ?? '');
    if (!instA) throw new Error(`Institution creation failed: ${JSON.stringify(createInstitution.body)}`);
    createdInstitutionIds.push(instA);
    const ownerToken = await switchTo(owner.token, owner.cookie, instA);

    const branchTwo = await call('POST', '/institutions/current/branches', {
      token: ownerToken,
      body: { name: 'Branch Two', code: 'BR2' },
    });
    check(
      'owner with @RequirePermission(course:manage) can create a branch (201)',
      branchTwo.status === 201 && branchTwo.body?.code === 'BR2',
      branchTwo.body,
    );

    const branchRows = await adminDb.pool.query<{ id: string; code: string }>(
      'select id, code from branches where institution_id = $1 order by code',
      [instA],
    );
    const branchMainId = branchRows.rows.find((row) => row.code === 'MAIN')?.id as string;
    const branchTwoId = branchRows.rows.find((row) => row.code === 'BR2')?.id as string;
    check(
      'institution has the default MAIN branch and the newly created BR2 branch',
      Boolean(branchMainId && branchTwoId) && branchRows.rows.length === 2,
      branchRows.rows,
    );

    const roleRows = await adminDb.pool.query<{ id: string; key: string }>(
      'select id, key from roles where institution_id = $1',
      [instA],
    );
    const roleIds = Object.fromEntries(roleRows.rows.map((row) => [row.key, row.id]));
    const ownerRoleId = roleIds.owner as string;

    const teacher = await signup('Tariq Teacher', 'perm-teacher');
    const ta = await signup('Tina Assistant', 'perm-ta');
    const student1 = await signup('Sadia Student', 'perm-student1');
    const student2 = await signup('Samir Student', 'perm-student2');
    const parent = await signup('Parvin Parent', 'perm-parent');
    const accountant = await signup('Amina Accountant', 'perm-accountant');
    const branchAdmin = await signup('Bashir BranchAdmin', 'perm-branchadmin');

    const insertMembership = async (
      userId: string,
      roleKey: string,
      branchScope: string[] | null = null,
    ): Promise<void> => {
      await adminDb.pool.query(
        `insert into memberships (id, institution_id, user_id, role_id, branch_scope, status)
         values ($1, $2, $3, $4, $5::uuid[], 'active')`,
        [randomUUID(), instA, userId, roleIds[roleKey], branchScope],
      );
    };

    await insertMembership(teacher.userId, 'teacher');
    await insertMembership(ta.userId, 'ta');
    await insertMembership(student1.userId, 'student');
    await insertMembership(student2.userId, 'student');
    await insertMembership(parent.userId, 'parent');
    await insertMembership(accountant.userId, 'accountant');
    await insertMembership(branchAdmin.userId, 'admin', [branchMainId]);

    const teacherToken = await switchTo(teacher.token, teacher.cookie, instA);
    const taToken = await switchTo(ta.token, ta.cookie, instA);
    const student1Token = await switchTo(student1.token, student1.cookie, instA);
    const student2Token = await switchTo(student2.token, student2.cookie, instA);
    const parentToken = await switchTo(parent.token, parent.cookie, instA);
    const accountantToken = await switchTo(accountant.token, accountant.cookie, instA);
    const branchAdminToken = await switchTo(branchAdmin.token, branchAdmin.cookie, instA);

    // --- 2. Academic/assessment fixtures (no product endpoints yet) -----------------
    const sessionId = randomUUID();
    const courseId = randomUUID();
    const section1 = randomUUID();
    const section2 = randomUUID();
    const baseNow = new Date();
    const pastPublished = new Date(baseNow.getTime() - 60 * 60_000);
    const futurePublished = new Date(baseNow.getTime() + 60 * 60_000);
    const examStarts = new Date(baseNow.getTime() - 10 * 60_000);
    const examEnds = new Date(baseNow.getTime() + 50 * 60_000);
    const gradePublished = randomUUID();
    const gradeDraft = randomUUID();
    const gradeFuture = randomUUID();
    const gradeOther = randomUUID();
    const examActive = randomUUID();

    await adminDb.pool.query(
      `insert into academic_sessions (id, institution_id, name, starts_on, ends_on, is_active)
       values ($1, $2, $3, '2026-01-01', '2026-12-31', true)`,
      [sessionId, instA, `Session ${suffix}`],
    );
    await adminDb.pool.query(
      `insert into courses (id, institution_id, code, title)
       values ($1, $2, $3, 'General Course')`,
      [courseId, instA, `GEN-${suffix}`],
    );
    await adminDb.pool.query(
      `insert into sections (id, institution_id, course_id, academic_session_id, branch_id, name)
       values ($1, $2, $3, $4, $5, 'Grade 7 - A'), ($6, $2, $3, $4, $7, 'Grade 7 - B')`,
      [section1, instA, courseId, sessionId, branchMainId, section2, branchTwoId],
    );
    await adminDb.pool.query(
      `insert into section_staff (id, institution_id, section_id, user_id, role)
       values ($1, $2, $3, $4, 'teacher'), ($5, $2, $3, $6, 'ta')`,
      [randomUUID(), instA, section1, teacher.userId, randomUUID(), ta.userId],
    );
    await adminDb.pool.query(
      `insert into enrollments (id, institution_id, section_id, student_user_id, roll_number, status)
       values ($1, $2, $3, $4, $5, 'active'), ($6, $2, $7, $8, $9, 'active')`,
      [
        randomUUID(),
        instA,
        section1,
        student1.userId,
        `R-${suffix}-1`,
        randomUUID(),
        section2,
        student2.userId,
        `R-${suffix}-2`,
      ],
    );
    await adminDb.pool.query(
      `insert into guardian_links (id, institution_id, guardian_user_id, student_user_id, relationship, status)
       values ($1, $2, $3, $4, 'guardian', 'active'),
              ($5, $2, $3, $6, 'guardian', 'revoked')`,
      [randomUUID(), instA, parent.userId, student1.userId, randomUUID(), student2.userId],
    );
    await adminDb.pool.query(
      `insert into exams (id, institution_id, section_id, title, starts_at, ends_at, created_by_user_id)
       values ($1, $2, $3, 'Active Quiz', $4, $5, $6)`,
      [examActive, instA, section1, examStarts, examEnds, teacher.userId],
    );
    await adminDb.pool.query(
      `insert into grades (id, institution_id, section_id, student_user_id, title, score, max_score, version, published_at, created_by_user_id)
       values ($1, $2, $3, $4, 'Published', 80, 100, 1, $5, $6),
              ($7, $2, $3, $4, 'Draft', 70, 100, 1, null, $6),
              ($8, $2, $3, $4, 'Scheduled', 90, 100, 1, $9, $6),
              ($10, $2, $11, $12, 'Other Student', 85, 100, 1, $5, $6)`,
      [
        gradePublished,
        instA,
        section1,
        student1.userId,
        pastPublished,
        teacher.userId,
        gradeDraft,
        gradeFuture,
        futurePublished,
        gradeOther,
        section2,
        student2.userId,
      ],
    );

    // --- 3. Endpoint x role matrix through @RequirePermission + PermissionsGuard ----
    const membersOwner = await call('GET', '/institutions/current/members', { token: ownerToken });
    check(
      'owner (all scope) passes @RequirePermission(user:invite) on GET /institutions/current/members',
      membersOwner.status === 200 && membersOwner.body?.members?.length === 8,
      membersOwner.body,
    );
    const subjectKeyOwner = permissions.subjectKey(instA, owner.userId);
    const scopesKeyOwner = permissions.scopesKey(instA, ownerRoleId);
    check(
      'permission resolution is cached in Redis per (user, institution) and per role',
      (await redis.exists(subjectKeyOwner)) === 1 && (await redis.exists(scopesKeyOwner)) === 1,
      { subjectKeyOwner, scopesKeyOwner },
    );
    const ttl = await redis.ttl(scopesKeyOwner);
    check(
      'cached permission entries carry a positive bounded TTL',
      ttl > 0 && ttl <= 300,
      { ttl },
    );

    const updateOwner = await call('PATCH', '/institutions/current', {
      token: ownerToken,
      body: { name: `Permissions Academy ${suffix} Updated` },
    });
    check(
      'owner can update institution settings (PATCH /institutions/current -> 200)',
      updateOwner.status === 200 && updateOwner.body?.name === `Permissions Academy ${suffix} Updated`,
      updateOwner.body,
    );
    const invitesOwner = await call('POST', '/guardians/invites', {
      token: ownerToken,
      body: { studentUserId: student1.userId, guardianPhone: uniquePhone() },
    });
    check(
      'owner can create a guardian invite (POST /guardians/invites -> 201)',
      invitesOwner.status === 201 && Boolean(invitesOwner.body?.inviteId),
      invitesOwner.body,
    );
    const linksOwner = await call('GET', '/guardians/links', { token: ownerToken });
    check(
      'owner can list guardian links (GET /guardians/links -> 200)',
      linksOwner.status === 200 && (linksOwner.body?.links?.length ?? 0) === 1,
      linksOwner.body,
    );
    const uploadOwner = await call('POST', '/onboarding/students', {
      token: ownerToken,
      body: {},
    });
    check(
      'owner passes the onboarding permission guard and reaches validation (400 file_required)',
      uploadOwner.status === 400 && uploadOwner.body?.code === 'file_required',
      uploadOwner.body,
    );

    const updateTeacher = await call('PATCH', '/institutions/current', {
      token: teacherToken,
      body: { name: 'Should not change' },
    });
    check(
      'teacher own_sections scope cannot update institution-wide settings (403 permission_denied)',
      updateTeacher.status === 403 && updateTeacher.body?.code === 'permission_denied',
      updateTeacher.body,
    );
    const membersTeacher = await call('GET', '/institutions/current/members', { token: teacherToken });
    check(
      'teacher students_own_sections scope cannot list all institution members (403 permission_denied)',
      membersTeacher.status === 403 && membersTeacher.body?.code === 'permission_denied',
      membersTeacher.body,
    );
    const branchTeacher = await call('POST', '/institutions/current/branches', {
      token: teacherToken,
      body: { name: 'Teacher Branch', code: 'TB' },
    });
    check(
      'teacher cannot create branches (403 permission_denied)',
      branchTeacher.status === 403 && branchTeacher.body?.code === 'permission_denied',
      branchTeacher.body,
    );
    const uploadTeacher = await call('POST', '/onboarding/students', {
      token: teacherToken,
      body: {},
    });
    check(
      'teacher cannot bulk-onboard students (403 permission_denied)',
      uploadTeacher.status === 403 && uploadTeacher.body?.code === 'permission_denied',
      uploadTeacher.body,
    );
    const linksTeacher = await call('GET', '/guardians/links', { token: teacherToken });
    check(
      'teacher holds user:invite so the grant-level guard allows GET /guardians/links (200)',
      linksTeacher.status === 200,
      linksTeacher.body,
    );
    const inviteTeacherOwn = await call('POST', '/guardians/invites', {
      token: teacherToken,
      body: { studentUserId: student1.userId, guardianPhone: uniquePhone() },
    });
    check(
      'teacher can invite a guardian for a student in their own section (201)',
      inviteTeacherOwn.status === 201,
      inviteTeacherOwn.body,
    );
    const inviteTeacherOther = await call('POST', '/guardians/invites', {
      token: teacherToken,
      body: { studentUserId: student2.userId, guardianPhone: uniquePhone() },
    });
    check(
      'teacher cannot invite a guardian for a student outside their section (403 permission_denied)',
      inviteTeacherOther.status === 403 && inviteTeacherOther.body?.code === 'permission_denied',
      inviteTeacherOther.body,
    );
    const teacherCodeOwn = await call('POST', '/guardians/link-code', {
      token: teacherToken,
      body: { studentUserId: student1.userId },
    });
    check(
      'teacher can generate a guardian link code for a student in their own section (201)',
      teacherCodeOwn.status === 201 && Boolean(teacherCodeOwn.body?.code),
      teacherCodeOwn.body,
    );
    const teacherCodeOther = await call('POST', '/guardians/link-code', {
      token: teacherToken,
      body: { studentUserId: student2.userId },
    });
    check(
      'teacher cannot generate a guardian link code for a student outside their section (403)',
      teacherCodeOther.status === 403 && teacherCodeOther.body?.code === 'permission_denied',
      teacherCodeOther.body,
    );

    const updateTa = await call('PATCH', '/institutions/current', {
      token: taToken,
      body: { name: 'TA edit' },
    });
    const linksTa = await call('GET', '/guardians/links', { token: taToken });
    const uploadTa = await call('POST', '/onboarding/students', { token: taToken, body: {} });
    const codeTa = await call('POST', '/guardians/link-code', {
      token: taToken,
      body: { studentUserId: student1.userId },
    });
    check(
      'TA is denied institution settings, onboarding, link listing and link codes (403 permission_denied)',
      updateTa.status === 403 &&
        updateTa.body?.code === 'permission_denied' &&
        linksTa.status === 403 &&
        linksTa.body?.code === 'permission_denied' &&
        uploadTa.status === 403 &&
        uploadTa.body?.code === 'permission_denied' &&
        codeTa.status === 403 &&
        codeTa.body?.code === 'permission_denied',
      { updateTa: updateTa.body, linksTa: linksTa.body, uploadTa: uploadTa.body, codeTa: codeTa.body },
    );

    const updateStudent = await call('PATCH', '/institutions/current', {
      token: student1Token,
      body: { name: 'Student edit' },
    });
    const linksStudent = await call('GET', '/guardians/links', { token: student1Token });
    const uploadStudent = await call('POST', '/onboarding/students', {
      token: student1Token,
      body: {},
    });
    const studentCodeSelf = await call('POST', '/guardians/link-code', {
      token: student1Token,
      body: {},
    });
    const studentCodeOther = await call('POST', '/guardians/link-code', {
      token: student1Token,
      body: { studentUserId: student2.userId },
    });
    check(
      'student is denied settings, onboarding and link listing (403 permission_denied)',
      updateStudent.status === 403 &&
        updateStudent.body?.code === 'permission_denied' &&
        linksStudent.status === 403 &&
        linksStudent.body?.code === 'permission_denied' &&
        uploadStudent.status === 403 &&
        uploadStudent.body?.code === 'permission_denied',
      { updateStudent: updateStudent.body, linksStudent: linksStudent.body, uploadStudent: uploadStudent.body },
    );
    check(
      'student can still generate their own guardian link code (201) but not another student’s (403)',
      studentCodeSelf.status === 201 &&
        Boolean(studentCodeSelf.body?.code) &&
        studentCodeOther.status === 403 &&
        studentCodeOther.body?.code === 'permission_denied',
      { self: studentCodeSelf.body, other: studentCodeOther.body },
    );

    const linksParent = await call('GET', '/guardians/links', { token: parentToken });
    const codeParent = await call('POST', '/guardians/link-code', {
      token: parentToken,
      body: { studentUserId: student2.userId },
    });
    const inviteParent = await call('POST', '/guardians/invites', {
      token: parentToken,
      body: { studentUserId: student1.userId, guardianPhone: uniquePhone() },
    });
    const childrenParent = await call('GET', '/guardians/children', { token: parentToken });
    check(
      'parent is denied link listing, guardian link codes and invites (403 permission_denied)',
      linksParent.status === 403 &&
        linksParent.body?.code === 'permission_denied' &&
        codeParent.status === 403 &&
        codeParent.body?.code === 'permission_denied' &&
        inviteParent.status === 403 &&
        inviteParent.body?.code === 'permission_denied',
      { linksParent: linksParent.body, codeParent: codeParent.body, inviteParent: inviteParent.body },
    );
    const childIds = (childrenParent.body?.children ?? []).map((child: any) => child.studentUserId);
    check(
      'parent child switcher lists only active linked children (revoked link excluded)',
      childrenParent.status === 200 &&
        childIds.length === 1 &&
        childIds[0] === student1.userId,
      childrenParent.body,
    );

    const updateAccountant = await call('PATCH', '/institutions/current', {
      token: accountantToken,
      body: { name: 'Accountant edit' },
    });
    const linksAccountant = await call('GET', '/guardians/links', { token: accountantToken });
    const uploadAccountant = await call('POST', '/onboarding/students', {
      token: accountantToken,
      body: {},
    });
    check(
      'accountant with fee-only grants cannot touch institution, onboarding or guardian routes (403 permission_denied)',
      updateAccountant.status === 403 &&
        updateAccountant.body?.code === 'permission_denied' &&
        linksAccountant.status === 403 &&
        linksAccountant.body?.code === 'permission_denied' &&
        uploadAccountant.status === 403 &&
        uploadAccountant.body?.code === 'permission_denied',
      {
        updateAccountant: updateAccountant.body,
        linksAccountant: linksAccountant.body,
        uploadAccountant: uploadAccountant.body,
      },
    );

    const updateBranchAdmin = await call('PATCH', '/institutions/current', {
      token: branchAdminToken,
      body: { name: 'Branch admin edit' },
    });
    const membersBranchAdmin = await call('GET', '/institutions/current/members', {
      token: branchAdminToken,
    });
    const uploadBranchAdmin = await call('POST', '/onboarding/students', {
      token: branchAdminToken,
      body: {},
    });
    check(
      'branch-scoped admin cannot perform institution-wide actions outside branch scope (403 permission_denied)',
      updateBranchAdmin.status === 403 &&
        updateBranchAdmin.body?.code === 'permission_denied' &&
        membersBranchAdmin.status === 403 &&
        membersBranchAdmin.body?.code === 'permission_denied' &&
        uploadBranchAdmin.status === 403 &&
        uploadBranchAdmin.body?.code === 'permission_denied',
      {
        updateBranchAdmin: updateBranchAdmin.body,
        membersBranchAdmin: membersBranchAdmin.body,
        uploadBranchAdmin: uploadBranchAdmin.body,
      },
    );

    const noToken = await call('GET', '/institutions/current/members');
    check(
      'global permission guard rejects a missing access token with 401 problem details',
      noToken.status === 401 &&
        (noToken.headers.get('content-type') ?? '').includes('application/problem+json'),
      noToken.body,
    );
    const unscoped = await call('GET', '/institutions/current/members', { token: owner.token });
    check(
      'global permission guard requires an institution-scoped token (403 institution_required)',
      unscoped.status === 403 && unscoped.body?.code === 'institution_required',
      unscoped.body,
    );

    // --- 4. PolicyService.can(user, action, resource, now) ---------------------------
    const ownerSubject = await requireSubject('owner', owner.userId, instA);
    const teacherSubject = await requireSubject('teacher', teacher.userId, instA);
    const taSubject = await requireSubject('ta', ta.userId, instA);
    const student1Subject = await requireSubject('student1', student1.userId, instA);
    const student2Subject = await requireSubject('student2', student2.userId, instA);
    const parentSubject = await requireSubject('parent', parent.userId, instA);
    const accountantSubject = await requireSubject('accountant', accountant.userId, instA);
    const branchAdminSubject = await requireSubject('branchAdmin', branchAdmin.userId, instA);
    check(
      'resolved subjects include role, permission scopes and membership branch scope',
      teacherSubject.role === 'teacher' &&
        teacherSubject.scopes['submission:grade'] === 'own_sections' &&
        branchAdminSubject.branchScope?.length === 1 &&
        branchAdminSubject.branchScope[0] === branchMainId &&
        student1Subject.branchScope === null,
      {
        teacherScopes: teacherSubject.scopes,
        branchAdminBranchScope: branchAdminSubject.branchScope,
      },
    );
    check(
      'a user with no active membership in the institution resolves to null',
      (await permissions.getSubject(randomUUID(), instA)) === null,
    );

    const s1 = section1;
    const s2 = section2;
    const now = new Date();
    const windowResource = {
      type: 'exam' as const,
      sectionId: s1,
      opensAt: new Date(now.getTime() - 60_000),
      closesAt: new Date(now.getTime() + 3_600_000),
    };
    const pastGrade = (studentUserId: string, publishedAt: Date | null) => ({
      type: 'grade' as const,
      sectionId: s1,
      studentUserId,
      publishedAt,
    });

    check(
      'PolicyService.can: owner all-scope is allowed everywhere',
      (await boolCan(ownerSubject, 'course:manage', { type: 'institution' })) &&
        (await boolCan(ownerSubject, 'grade:view', pastGrade(student2.userId, pastPublished))),
    );
    check(
      'PolicyService.can: teacher submission:grade / grade:publish only in own sections',
      (await boolCan(teacherSubject, 'submission:grade', { type: 'section', sectionId: s1 })) &&
        !(await boolCan(teacherSubject, 'submission:grade', { type: 'section', sectionId: s2 })) &&
        (await boolCan(teacherSubject, 'grade:publish', { type: 'section', sectionId: s1 })) &&
        !(await boolCan(teacherSubject, 'grade:publish', { type: 'section', sectionId: s2 })),
    );
    check(
      'PolicyService.can: teacher user:invite is limited to students in own sections',
      (await boolCan(teacherSubject, 'user:invite', { type: 'student', studentUserId: student1.userId })) &&
        !(await boolCan(teacherSubject, 'user:invite', { type: 'student', studentUserId: student2.userId })),
    );
    const teacherInstDenied = await evaluate(teacherSubject, 'course:manage', { type: 'institution' });
    check(
      'PolicyService.can: teacher own_sections scope is denied on an institution-level resource',
      !teacherInstDenied.allowed && teacherInstDenied.reason === 'invalid_resource',
      teacherInstDenied,
    );
    check(
      'PolicyService.can: TA assigned scope only grades in assigned sections and never publishes',
      (await boolCan(taSubject, 'submission:grade', { type: 'section', sectionId: s1 })) &&
        !(await boolCan(taSubject, 'submission:grade', { type: 'section', sectionId: s2 })) &&
        !(await boolCan(taSubject, 'grade:publish', { type: 'section', sectionId: s1 })),
    );
    check(
      'PolicyService.can: student content:view/submission:create require active enrollment',
      (await boolCan(student1Subject, 'content:view', { type: 'section', sectionId: s1 })) &&
        !(await boolCan(student1Subject, 'content:view', { type: 'section', sectionId: s2 })) &&
        (await boolCan(student1Subject, 'submission:create', { type: 'section', sectionId: s1 })) &&
        !(await boolCan(student2Subject, 'content:view', { type: 'section', sectionId: s1 })),
    );
    const studentDraft = await evaluate(
      student1Subject,
      'grade:view',
      pastGrade(student1.userId, null),
    );
    const studentFuture = await evaluate(
      student1Subject,
      'grade:view',
      pastGrade(student1.userId, futurePublished),
    );
    const studentOtherGrade = await evaluate(
      student1Subject,
      'grade:view',
      pastGrade(student2.userId, pastPublished),
    );
    check(
      'PolicyService.can: student grade:view is own + published only',
      (await boolCan(student1Subject, 'grade:view', pastGrade(student1.userId, pastPublished))) &&
        !studentDraft.allowed &&
        studentDraft.reason === 'not_published' &&
        !studentFuture.allowed &&
        studentFuture.reason === 'not_published' &&
        !studentOtherGrade.allowed &&
        studentOtherGrade.reason === 'self_only',
      { studentDraft, studentFuture, studentOtherGrade },
    );
    check(
      'PolicyService.can: student exam:take requires enrollment and an open [opensAt, closesAt) window',
      (await boolCan(student1Subject, 'exam:take', windowResource, now)) &&
        !(await boolCan(student1Subject, 'exam:take', windowResource, new Date(now.getTime() - 120_000))) &&
        !(await boolCan(student1Subject, 'exam:take', windowResource, new Date(now.getTime() + 3_600_000))) &&
        !(await boolCan(student2Subject, 'exam:take', windowResource, now)),
    );
    const studentTutorLocked = await evaluate(student1Subject, 'ai:tutor', {
      type: 'tutor',
      sectionId: s1,
    });
    check(
      'PolicyService.can: AI tutor is locked for a student during an active exam and allowed otherwise',
      !studentTutorLocked.allowed &&
        studentTutorLocked.reason === 'tutor_locked_exam' &&
        (await boolCan(student2Subject, 'ai:tutor', { type: 'tutor', sectionId: s2 })),
      studentTutorLocked,
    );
    check(
      'PolicyService.can: student attendance self_qr and own attendance:view',
      (await boolCan(student1Subject, 'attendance:mark', {
        type: 'attendance',
        studentUserId: student1.userId,
        sectionId: s1,
      })) &&
        !(await boolCan(student1Subject, 'attendance:mark', {
          type: 'attendance',
          studentUserId: student2.userId,
          sectionId: s1,
        })) &&
        (await boolCan(student1Subject, 'attendance:view', {
          type: 'attendance',
          studentUserId: student1.userId,
        })) &&
        !(await boolCan(student1Subject, 'attendance:view', {
          type: 'attendance',
          studentUserId: student2.userId,
        })),
    );
    const parentOtherChild = await evaluate(
      parentSubject,
      'grade:view',
      pastGrade(student2.userId, pastPublished),
    );
    const parentDraft = await evaluate(
      parentSubject,
      'grade:view',
      pastGrade(student1.userId, null),
    );
    check(
      'PolicyService.can: parent grade:view is linked children + published only',
      (await boolCan(parentSubject, 'grade:view', pastGrade(student1.userId, pastPublished))) &&
        !parentDraft.allowed &&
        parentDraft.reason === 'not_published' &&
        !parentOtherChild.allowed &&
        parentOtherChild.reason === 'guardian_link_missing',
      { parentDraft, parentOtherChild },
    );
    check(
      'PolicyService.can: parent attendance/fee child scopes ignore revoked links and deny other resources',
      (await boolCan(parentSubject, 'attendance:view', {
        type: 'attendance',
        studentUserId: student1.userId,
      })) &&
        !(await boolCan(parentSubject, 'attendance:view', {
          type: 'attendance',
          studentUserId: student2.userId,
        })) &&
        (await boolCan(parentSubject, 'fee:view', { type: 'fee', studentUserId: student1.userId })) &&
        !(await boolCan(parentSubject, 'content:view', { type: 'section', sectionId: s1 })),
    );
    check(
      'PolicyService.can: accountant sees fees only (no grades/content)',
      (await boolCan(accountantSubject, 'fee:view', { type: 'fee', studentUserId: student1.userId })) &&
        (await boolCan(accountantSubject, 'fee:manage', { type: 'institution' })) &&
        !(await boolCan(accountantSubject, 'grade:view', pastGrade(student1.userId, pastPublished))) &&
        !(await boolCan(accountantSubject, 'content:view', { type: 'section', sectionId: s1 })),
    );
    const branchOtherSection = await evaluate(branchAdminSubject, 'content:view', {
      type: 'section',
      sectionId: s2,
    });
    check(
      'PolicyService.can: branch scope restricts sections, grades, fees and institution-level actions',
      (await boolCan(branchAdminSubject, 'content:view', { type: 'section', sectionId: s1 })) &&
        !branchOtherSection.allowed &&
        branchOtherSection.reason === 'branch_scope' &&
        (await boolCan(branchAdminSubject, 'grade:view', pastGrade(student1.userId, pastPublished))) &&
        !(await boolCan(branchAdminSubject, 'grade:view', {
          type: 'grade',
          sectionId: s2,
          studentUserId: student2.userId,
          publishedAt: pastPublished,
        })) &&
        (await boolCan(branchAdminSubject, 'fee:view', {
          type: 'fee',
          studentUserId: student1.userId,
          branchId: branchMainId,
        })) &&
        !(await boolCan(branchAdminSubject, 'fee:view', {
          type: 'fee',
          studentUserId: student1.userId,
          branchId: branchTwoId,
        })) &&
        !(await boolCan(branchAdminSubject, 'course:manage', { type: 'institution' })),
      branchOtherSection,
    );

    const beforeExam = new Date(examStarts.getTime() - 1);
    const atExamStart = examStarts;
    const justBeforeExamEnd = new Date(examEnds.getTime() - 1);
    const atExamEnd = examEnds;
    const tutorBefore = await evaluate(
      student1Subject,
      'ai:tutor',
      { type: 'tutor', sectionId: s1 },
      beforeExam,
    );
    const tutorAtStart = await evaluate(
      student1Subject,
      'ai:tutor',
      { type: 'tutor', sectionId: s1 },
      atExamStart,
    );
    const tutorJustBeforeEnd = await evaluate(
      student1Subject,
      'ai:tutor',
      { type: 'tutor', sectionId: s1 },
      justBeforeExamEnd,
    );
    const tutorAtEnd = await evaluate(
      student1Subject,
      'ai:tutor',
      { type: 'tutor', sectionId: s1 },
      atExamEnd,
    );
    check(
      'PolicyService time rule: AI tutor lock covers only [startsAt, endsAt)',
      tutorBefore.allowed &&
        !tutorAtStart.allowed &&
        tutorAtStart.reason === 'tutor_locked_exam' &&
        !tutorJustBeforeEnd.allowed &&
        tutorJustBeforeEnd.reason === 'tutor_locked_exam' &&
        tutorAtEnd.allowed,
      { tutorBefore, tutorAtStart, tutorJustBeforeEnd, tutorAtEnd },
    );

    const branchFeeOwn = await evaluate(branchAdminSubject, 'fee:view', {
      type: 'fee',
      studentUserId: student1.userId,
    });
    const branchFeeOther = await evaluate(branchAdminSubject, 'fee:view', {
      type: 'fee',
      studentUserId: student2.userId,
    });
    check(
      'PolicyService branch scope: studentUserId resources resolve the student branch through active enrollments',
      branchFeeOwn.allowed &&
        !branchFeeOther.allowed &&
        branchFeeOther.reason === 'branch_scope',
      { branchFeeOwn, branchFeeOther },
    );

    const parentRevokedAttendance = await evaluate(parentSubject, 'attendance:view', {
      type: 'attendance',
      studentUserId: student2.userId,
    });
    check(
      'PolicyService guardian rule: a revoked guardian link is denied as guardian_link_missing',
      !parentRevokedAttendance.allowed &&
        parentRevokedAttendance.reason === 'guardian_link_missing',
      parentRevokedAttendance,
    );

    const unknownScopeSubject: PolicySubject = {
      ...ownerSubject,
      scopes: { ...ownerSubject.scopes, 'content:view': 'mystery_scope' },
    };
    const unknownScopeDecision = await evaluate(unknownScopeSubject, 'content:view', {
      type: 'section',
      sectionId: s1,
    });
    check(
      'PolicyService rejects unknown scopes with unknown_scope',
      !unknownScopeDecision.allowed &&
        unknownScopeDecision.reason === 'unknown_scope' &&
        unknownScopeDecision.scope === 'mystery_scope',
      unknownScopeDecision,
    );

    let invalidNowRejected = false;
    try {
      await evaluate(
        student1Subject,
        'content:view',
        { type: 'section', sectionId: s1 },
        new Date('not-a-date'),
      );
    } catch (error) {
      invalidNowRejected = error instanceof Error && /valid Date/.test(error.message);
    }
    check('PolicyService rejects an invalid `now` Date', invalidNowRejected);

    // --- 5. visibleSectionsWhere / visibleGradesWhere SQL fragments ------------------
    async function visibleSectionIds(subject: PolicySubject): Promise<string[]> {
      const rows = await db.withContext(instA, subject.userId, (tx) =>
        tx
          .select({ id: sections.id })
          .from(sections)
          .where(and(eq(sections.institutionId, instA), visibleSectionsWhere(subject))),
      );
      return rows.map((row) => row.id).sort();
    }

    async function visibleGradeIds(subject: PolicySubject, at: Date = now): Promise<string[]> {
      const rows = await db.withContext(instA, subject.userId, (tx) =>
        tx
          .select({ id: grades.id })
          .from(grades)
          .where(and(eq(grades.institutionId, instA), visibleGradesWhere(subject, at))),
      );
      return rows.map((row) => row.id).sort();
    }

    const sortedIds = (...ids: string[]) => [...ids].sort();
    check(
      'visibleSectionsWhere: owner sees all sections, teacher/TA/student/branch-admin see their own, parent fails closed',
      JSON.stringify(await visibleSectionIds(ownerSubject)) === JSON.stringify(sortedIds(s1, s2)) &&
        JSON.stringify(await visibleSectionIds(teacherSubject)) === JSON.stringify([s1]) &&
        JSON.stringify(await visibleSectionIds(taSubject)) === JSON.stringify([s1]) &&
        JSON.stringify(await visibleSectionIds(student1Subject)) === JSON.stringify([s1]) &&
        JSON.stringify(await visibleSectionIds(student2Subject)) === JSON.stringify([s2]) &&
        JSON.stringify(await visibleSectionIds(branchAdminSubject)) === JSON.stringify([s1]) &&
        (await visibleSectionIds(parentSubject)).length === 0,
    );
    check(
      'visibleGradesWhere: staff see drafts only in their sections; students/parents see only published grades at or before now',
      JSON.stringify(await visibleGradeIds(ownerSubject)) ===
        JSON.stringify(sortedIds(gradePublished, gradeDraft, gradeFuture, gradeOther)) &&
        JSON.stringify(await visibleGradeIds(teacherSubject)) ===
          JSON.stringify(sortedIds(gradePublished, gradeDraft, gradeFuture)) &&
        JSON.stringify(await visibleGradeIds(taSubject)) ===
          JSON.stringify(sortedIds(gradePublished, gradeDraft, gradeFuture)) &&
        JSON.stringify(await visibleGradeIds(student1Subject)) === JSON.stringify([gradePublished]) &&
        JSON.stringify(await visibleGradeIds(student2Subject)) === JSON.stringify([gradeOther]) &&
        JSON.stringify(await visibleGradeIds(parentSubject)) === JSON.stringify([gradePublished]) &&
        JSON.stringify(await visibleGradeIds(branchAdminSubject)) ===
          JSON.stringify(sortedIds(gradePublished, gradeDraft, gradeFuture)) &&
        (await visibleGradeIds(accountantSubject)).length === 0,
    );
    check(
      'visibleGradesWhere: publication time filter is evaluated against the supplied `now`',
      (await visibleGradeIds(student1Subject, new Date(baseNow.getTime() - 2 * 60 * 60_000)))
        .length === 0 &&
        JSON.stringify(
          await visibleGradeIds(student1Subject, new Date(baseNow.getTime() + 2 * 60 * 60_000)),
        ) === JSON.stringify(sortedIds(gradePublished, gradeFuture)),
    );
    check(
      'RLS on new exams/grades tables fails closed without institution context',
      (await db.withContext(undefined, undefined, (tx) =>
        tx.select({ id: grades.id }).from(grades),
      )).length === 0 &&
        (await db.withContext(undefined, undefined, (tx) =>
          tx.select({ id: exams.id }).from(exams),
        )).length === 0 &&
        (await db.withContext(randomUUID(), owner.userId, (tx) =>
          tx.select({ id: grades.id }).from(grades),
        )).length === 0 &&
        (await db.withContext(instA, owner.userId, (tx) =>
          tx.select({ id: exams.id }).from(exams),
        )).length === 1,
    );

    // --- 5b. Inactive enrollment revokes student ABAC and SQL visibility --------------
    await adminDb.pool.query(
      `update enrollments set status = 'inactive' where section_id = $1 and student_user_id = $2`,
      [s1, student1.userId],
    );
    try {
      const inactiveContent = await evaluate(student1Subject, 'content:view', {
        type: 'section',
        sectionId: s1,
      });
      const inactiveExam = await evaluate(
        student1Subject,
        'exam:take',
        windowResource,
        now,
      );
      const inactiveTutor = await evaluate(
        student1Subject,
        'ai:tutor',
        { type: 'tutor', sectionId: s1 },
        beforeExam,
      );
      const inactiveSelfQr = await evaluate(student1Subject, 'attendance:mark', {
        type: 'attendance',
        studentUserId: student1.userId,
        sectionId: s1,
      });
      const inactiveSections = await visibleSectionIds(student1Subject);
      check(
        'inactive enrollment revokes student policies and visibleSectionsWhere rows',
        !inactiveContent.allowed &&
          inactiveContent.reason === 'not_enrolled' &&
          !inactiveExam.allowed &&
          inactiveExam.reason === 'not_enrolled' &&
          !inactiveTutor.allowed &&
          inactiveTutor.reason === 'not_enrolled' &&
          !inactiveSelfQr.allowed &&
          inactiveSelfQr.reason === 'not_enrolled' &&
          inactiveSections.length === 0,
        { inactiveContent, inactiveExam, inactiveTutor, inactiveSelfQr, inactiveSections },
      );
    } finally {
      await adminDb.pool.query(
        `update enrollments set status = 'active' where section_id = $1 and student_user_id = $2`,
        [s1, student1.userId],
      );
    }
    check(
      'reactivating the enrollment restores student policy and section visibility',
      (await boolCan(student1Subject, 'content:view', { type: 'section', sectionId: s1 })) &&
        JSON.stringify(await visibleSectionIds(student1Subject)) === JSON.stringify([s1]),
    );

    // --- 6. Cache invalidation: direct invalidation and pub/sub ---------------------
    // Invalidate one subject entry and one institution flush.
    await permissions.invalidateSubject(owner.userId, instA);
    check(
      'invalidateSubject evicts the cached membership subject',
      (await redis.exists(subjectKeyOwner)) === 0,
    );
    const membersAfterSubjectEvict = await call('GET', '/institutions/current/members', {
      token: ownerToken,
    });
    check(
      'the next request repopulates the subject cache from Postgres',
      membersAfterSubjectEvict.status === 200 && (await redis.exists(subjectKeyOwner)) === 1,
      membersAfterSubjectEvict.body,
    );
    await permissions.invalidateInstitution(instA);
    check(
      'invalidateInstitution flushes every cached permission key for the tenant',
      (await scanKeys(redis, `learnloop:perm:*:${instA}:*`)).length === 0,
    );
    await call('GET', '/institutions/current/members', { token: ownerToken });

    // Role permission change -> cache serves stale value until invalidated, then
    // the guard denies; restoring + invalidating allows again.
    await adminDb.pool.query(
      `delete from role_permissions where role_id = $1 and permission_key = 'user:invite'`,
      [ownerRoleId],
    );
    try {
      const stillCached = await call('GET', '/institutions/current/members', { token: ownerToken });
      check(
        'role_permissions change is not visible while the cached role scopes are warm',
        stillCached.status === 200,
        stillCached.body,
      );
      await permissions.invalidateRole(instA, ownerRoleId);
      const scopeKeyCleared = (await redis.exists(scopesKeyOwner)) === 0;
      const afterInvalidate = await call('GET', '/institutions/current/members', {
        token: ownerToken,
      });
      check(
        'invalidateRole clears cached scopes and the guard denies the removed permission',
        scopeKeyCleared &&
          afterInvalidate.status === 403 &&
          afterInvalidate.body?.code === 'permission_denied',
        { scopeKeyCleared, body: afterInvalidate.body },
      );
    } finally {
      await adminDb.pool.query(
        `insert into role_permissions (role_id, permission_key, scope)
         values ($1, 'user:invite', 'all')
         on conflict (role_id, permission_key) do update set scope = 'all'`,
        [ownerRoleId],
      );
      await permissions.invalidateRole(instA, ownerRoleId);
    }
    const restored = await call('GET', '/institutions/current/members', { token: ownerToken });
    check(
      'restoring the role grant and invalidating the cache allows the request again',
      restored.status === 200,
      restored.body,
    );

    // Pub/sub path: publish an invalidation message without touching the key
    // directly; another API instance's subscriber must evict it.
    await adminDb.pool.query(
      `delete from role_permissions where role_id = $1 and permission_key = 'user:invite'`,
      [ownerRoleId],
    );
    try {
      const warmAgain = await call('GET', '/institutions/current/members', { token: ownerToken });
      check(
        'owner API request succeeds while the (now removed) grant is still cached',
        warmAgain.status === 200,
        warmAgain.body,
      );
      await redis.publish(
        PERMISSION_INVALIDATION_CHANNEL,
        JSON.stringify({ type: 'scopes', institutionId: instA, roleId: ownerRoleId }),
      );
      let keyGone = false;
      for (let attempt = 0; attempt < 40; attempt += 1) {
        if ((await redis.exists(scopesKeyOwner)) === 0) {
          keyGone = true;
          break;
        }
        await sleep(50);
      }
      check(
        'pub/sub permission invalidation evicts the cached role scopes key',
        keyGone,
      );
      const deniedAfterPubSub = await call('GET', '/institutions/current/members', {
        token: ownerToken,
      });
      check(
        'the guard re-resolves from Postgres after pub/sub invalidation and denies the removed permission',
        deniedAfterPubSub.status === 403 && deniedAfterPubSub.body?.code === 'permission_denied',
        deniedAfterPubSub.body,
      );
    } finally {
      await adminDb.pool.query(
        `insert into role_permissions (role_id, permission_key, scope)
         values ($1, 'user:invite', 'all')
         on conflict (role_id, permission_key) do update set scope = 'all'`,
        [ownerRoleId],
      );
      await permissions.invalidateRole(instA, ownerRoleId);
      await call('GET', '/institutions/current/members', { token: ownerToken });
    }
    check(
      'permission cache is restored and owned by Redis after the invalidation tests',
      (await redis.exists(subjectKeyOwner)) === 1 && (await redis.exists(scopesKeyOwner)) === 1,
    );
  } finally {
    try {
      await clearRateLimits();
      for (const institutionId of createdInstitutionIds) {
        const keys = [
          ...(await scanKeys(redis, `learnloop:perm:*:${institutionId}:*`)),
        ];
        if (keys.length > 0) await redis.del(...keys);
      }
      if (createdInstitutionIds.length > 0) {
        const memberRows = await adminDb.pool.query<{ user_id: string }>(
          'select distinct user_id from memberships where institution_id = any($1::uuid[])',
          [createdInstitutionIds],
        );
        for (const row of memberRows.rows) {
          if (!createdUserIds.includes(row.user_id)) createdUserIds.push(row.user_id);
        }
        await adminDb.pool.query('delete from institutions where id = any($1::uuid[])', [
          createdInstitutionIds,
        ]);
      }
      if (createdUserIds.length > 0 || createdEmails.length > 0) {
        await adminDb.pool.query(
          `delete from users
            where id = any($1::uuid[])
               or email = any($2::text[])`,
          [createdUserIds, createdEmails],
        );
      }
    } catch (cleanupError) {
      console.error('Cleanup warning:', cleanupError);
    }
    try {
      await app.close();
    } catch (closeError) {
      console.error('App close warning:', closeError);
    }
    await redis.quit().catch(() => undefined);
    await adminDb.close().catch(() => undefined);
  }

  console.log(`\nPermissions & ABAC verification passed (${passed} checks).`);
}

main().catch((error: unknown) => {
  console.error('\nPermissions verification failed:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});

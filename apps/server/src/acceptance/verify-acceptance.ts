import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { NestFactory } from '@nestjs/core';
import { createDb, type DatabaseHandle } from '@learnloop/db';
import { Redis } from 'ioredis';
import { AppModule } from '../app.module';

/**
 * Phase 1 Step 7 acceptance verification against real Postgres (RLS app role),
 * Redis and the in-process Nest API:
 *
 *   pnpm build && pnpm acceptance:verify
 *
 * Covers the roadmap acceptance contract:
 *  - table-driven endpoint x role matrix for every Phase 1 endpoint
 *    (anonymous, platform admin and all seeded institution roles);
 *  - time-condition table for report-card grade publication (draft, future,
 *    published, newly published and republished) for students, parents and staff;
 *  - a parent guessing another student's report-card id gets 404;
 *  - unpublished grades return nothing to students/parents;
 *  - RLS: a query without app.institution_id sees zero rows in every tenant table;
 *  - request-context / RLS checks against the live runtime database role.
 */

interface ApiResult {
  status: number;
  body: any;
  text: string;
  headers: Headers;
  refreshCookie?: string;
}

type RoleKey =
  | 'anonymous'
  | 'platformAdmin'
  | 'owner'
  | 'admin'
  | 'branchAdmin'
  | 'teacher'
  | 'ta'
  | 'student1'
  | 'student2'
  | 'parent'
  | 'accountant';

const ROLE_KEYS: RoleKey[] = [
  'anonymous',
  'platformAdmin',
  'owner',
  'admin',
  'branchAdmin',
  'teacher',
  'ta',
  'student1',
  'student2',
  'parent',
  'accountant',
];

const suffix = randomUUID().slice(0, 8);
const createdInstitutionIds: string[] = [];
const createdUserIds: string[] = [];
const createdEmails: string[] = [];
const createdPhones: string[] = [];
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

function normalizeStatuses(value: number | number[] | undefined): number[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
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
  if (!port) throw new Error('Could not determine the acceptance server port');
  const base = `http://127.0.0.1:${port}/api/v1`;

  const adminUrl =
    process.env.DATABASE_ADMIN_URL ?? 'postgresql://learnloop:learnloop@localhost:5432/learnloop';
  const runtimeUrl =
    process.env.DATABASE_URL ?? 'postgresql://learnloop_app:learnloop_app@localhost:5432/learnloop';
  const redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379';
  const adminDb = createDb(adminUrl, { max: 2 });
  const runtimeDb: DatabaseHandle = createDb(runtimeUrl, { max: 2 });
  const redis = new Redis(redisUrl);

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
        password: 'Str0ng-pass-acceptance!',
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

  try {
    await clearRateLimits();
    console.log('\nPhase 1 acceptance verification:');

    // =========================================================================
    // 1. Fixtures: institution, every seeded role, sections, grades and exam
    // =========================================================================
    const owner = await signup('Owner Acceptance', 'acc-owner');
    const createInstitution = await call('POST', '/institutions', {
      token: owner.token,
      body: { name: `Acceptance Academy ${suffix}`, timezone: 'Asia/Dhaka' },
    });
    const instA = String(createInstitution.body?.institution?.id ?? '');
    if (!instA) {
      throw new Error(`Institution creation failed: ${JSON.stringify(createInstitution.body)}`);
    }
    createdInstitutionIds.push(instA);
    const ownerToken = await switchTo(owner.token, owner.cookie, instA);

    const createBranch = await call('POST', '/institutions/current/branches', {
      token: ownerToken,
      body: { name: 'Branch Two', code: 'BR2' },
    });
    if (createBranch.status !== 201) {
      throw new Error(`Branch creation failed: ${JSON.stringify(createBranch.body)}`);
    }
    const branchRows = await adminDb.pool.query<{ id: string; code: string }>(
      'select id, code from branches where institution_id = $1 order by code',
      [instA],
    );
    const branchMainId = branchRows.rows.find((row) => row.code === 'MAIN')?.id as string;
    const branchTwoId = branchRows.rows.find((row) => row.code === 'BR2')?.id as string;
    if (!branchMainId || !branchTwoId) {
      throw new Error(`Branches missing: ${JSON.stringify(branchRows.rows)}`);
    }

    const roleRows = await adminDb.pool.query<{ id: string; key: string }>(
      'select id, key from roles where institution_id = $1',
      [instA],
    );
    const roleIds = Object.fromEntries(roleRows.rows.map((row) => [row.key, row.id]));

    const adminUser = await signup('Adil Admin', 'acc-admin');
    const branchAdminUser = await signup('Bashir BranchAdmin', 'acc-branchadmin');
    const teacher = await signup('Tariq Teacher', 'acc-teacher');
    const ta = await signup('Tina Assistant', 'acc-ta');
    const student1 = await signup('Sadia Student', 'acc-student1');
    const student2 = await signup('Samir Student', 'acc-student2');
    const parent = await signup('Parvin Parent', 'acc-parent');
    const accountant = await signup('Amina Accountant', 'acc-accountant');
    const platformAdmin = await signup('Pat Platform', 'acc-platform');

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

    await insertMembership(adminUser.userId, 'admin');
    await insertMembership(branchAdminUser.userId, 'admin', [branchMainId]);
    await insertMembership(teacher.userId, 'teacher');
    await insertMembership(ta.userId, 'ta');
    await insertMembership(student1.userId, 'student');
    await insertMembership(student2.userId, 'student');
    await insertMembership(parent.userId, 'parent');
    await insertMembership(accountant.userId, 'accountant');
    await adminDb.pool.query('update users set is_platform_admin = true where id = $1', [
      platformAdmin.userId,
    ]);

    const adminToken = await switchTo(adminUser.token, adminUser.cookie, instA);
    const branchAdminToken = await switchTo(branchAdminUser.token, branchAdminUser.cookie, instA);
    const teacherToken = await switchTo(teacher.token, teacher.cookie, instA);
    const taToken = await switchTo(ta.token, ta.cookie, instA);
    const student1Token = await switchTo(student1.token, student1.cookie, instA);
    const student2Token = await switchTo(student2.token, student2.cookie, instA);
    const parentToken = await switchTo(parent.token, parent.cookie, instA);
    const accountantToken = await switchTo(accountant.token, accountant.cookie, instA);
    const platformAdminToken = platformAdmin.token;

    const tokens: Record<RoleKey, string | undefined> = {
      anonymous: undefined,
      platformAdmin: platformAdminToken,
      owner: ownerToken,
      admin: adminToken,
      branchAdmin: branchAdminToken,
      teacher: teacherToken,
      ta: taToken,
      student1: student1Token,
      student2: student2Token,
      parent: parentToken,
      accountant: accountantToken,
    };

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

    await adminDb.pool.query(
      `insert into academic_sessions (id, institution_id, name, starts_on, ends_on, is_active)
       values ($1, $2, $3, '2026-01-01', '2026-12-31', true)`,
      [sessionId, instA, `Session ${suffix}`],
    );
    await adminDb.pool.query(
      `insert into courses (id, institution_id, code, title)
       values ($1, $2, $3, 'Acceptance Course')`,
      [courseId, instA, `ACC-${suffix}`],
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
      [randomUUID(), instA, section1, examStarts, examEnds, teacher.userId],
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

    // =========================================================================
    // 2. Table-driven endpoint x role matrix (every Phase 1 endpoint)
    // =========================================================================
    type BodySpec = unknown | ((role: RoleKey) => unknown);
    interface MatrixRow {
      name: string;
      method: string;
      path: string;
      body?: BodySpec;
      expected: Record<RoleKey, number>;
    }

    const randomJobId = randomUUID();
    const all = (status: number): Record<RoleKey, number> =>
      Object.fromEntries(ROLE_KEYS.map((role) => [role, status])) as Record<RoleKey, number>;

    const matrix: MatrixRow[] = [
      // Health (public)
      { name: 'GET /health/live', method: 'GET', path: '/health/live', expected: all(200) },
      { name: 'GET /health/ready', method: 'GET', path: '/health/ready', expected: all(200) },

      // Auth public flows
      {
        name: 'POST /auth/signup (invalid body)',
        method: 'POST',
        path: '/auth/signup',
        body: {},
        expected: all(400),
      },
      {
        name: 'POST /auth/login (unknown account)',
        method: 'POST',
        path: '/auth/login',
        body: (role: RoleKey) => ({
          email: `missing-${role}-${suffix}@learnloop.test`,
          password: 'Wrong-password-1!',
        }),
        expected: all(401),
      },
      {
        name: 'POST /auth/otp/request (invalid phone)',
        method: 'POST',
        path: '/auth/otp/request',
        body: { phone: 'not-a-phone' },
        expected: all(400),
      },
      {
        name: 'POST /auth/otp/verify (invalid body)',
        method: 'POST',
        path: '/auth/otp/verify',
        body: {},
        expected: all(400),
      },
      {
        name: 'POST /auth/2fa/verify (invalid body)',
        method: 'POST',
        path: '/auth/2fa/verify',
        body: {},
        expected: all(400),
      },
      {
        name: 'POST /auth/refresh (no refresh cookie)',
        method: 'POST',
        path: '/auth/refresh',
        expected: all(401),
      },
      {
        name: 'POST /auth/logout (no refresh cookie)',
        method: 'POST',
        path: '/auth/logout',
        expected: all(204),
      },
      {
        name: 'GET /auth/google (OIDC unconfigured)',
        method: 'GET',
        path: '/auth/google',
        expected: all(503),
      },
      {
        name: 'GET /auth/google/callback (OIDC unconfigured)',
        method: 'GET',
        path: '/auth/google/callback',
        expected: all(503),
      },

      // Auth authenticated flows
      {
        name: 'POST /auth/switch-institution (invalid body)',
        method: 'POST',
        path: '/auth/switch-institution',
        body: {},
        expected: {
          anonymous: 401,
          platformAdmin: 400,
          owner: 400,
          admin: 400,
          branchAdmin: 400,
          teacher: 400,
          ta: 400,
          student1: 400,
          student2: 400,
          parent: 400,
          accountant: 400,
        },
      },
      {
        name: 'GET /auth/me',
        method: 'GET',
        path: '/auth/me',
        expected: { ...all(200), anonymous: 401 },
      },
      {
        name: 'PATCH /auth/me (empty update)',
        method: 'PATCH',
        path: '/auth/me',
        body: {},
        expected: { ...all(200), anonymous: 401 },
      },
      {
        name: 'POST /auth/2fa/setup',
        method: 'POST',
        path: '/auth/2fa/setup',
        expected: { ...all(200), anonymous: 401 },
      },
      {
        name: 'POST /auth/2fa/enable (invalid body)',
        method: 'POST',
        path: '/auth/2fa/enable',
        body: {},
        expected: { ...all(400), anonymous: 401 },
      },
      {
        name: 'POST /auth/2fa/disable (invalid body)',
        method: 'POST',
        path: '/auth/2fa/disable',
        body: {},
        expected: { ...all(400), anonymous: 401 },
      },

      // Institutions
      {
        name: 'POST /institutions (invalid body)',
        method: 'POST',
        path: '/institutions',
        body: {},
        expected: { ...all(400), anonymous: 401 },
      },
      {
        name: 'GET /institutions',
        method: 'GET',
        path: '/institutions',
        expected: { ...all(200), anonymous: 401 },
      },
      {
        name: 'GET /institutions/current',
        method: 'GET',
        path: '/institutions/current',
        expected: {
          anonymous: 401,
          platformAdmin: 403,
          owner: 200,
          admin: 200,
          branchAdmin: 200,
          teacher: 200,
          ta: 200,
          student1: 200,
          student2: 200,
          parent: 200,
          accountant: 200,
        },
      },
      {
        name: 'PATCH /institutions/current (empty update)',
        method: 'PATCH',
        path: '/institutions/current',
        body: {},
        expected: {
          anonymous: 401,
          platformAdmin: 403,
          owner: 400,
          admin: 400,
          branchAdmin: 403,
          teacher: 403,
          ta: 403,
          student1: 403,
          student2: 403,
          parent: 403,
          accountant: 403,
        },
      },
      {
        name: 'GET /institutions/current/members',
        method: 'GET',
        path: '/institutions/current/members',
        expected: {
          anonymous: 401,
          platformAdmin: 403,
          owner: 200,
          admin: 200,
          branchAdmin: 403,
          teacher: 403,
          ta: 403,
          student1: 403,
          student2: 403,
          parent: 403,
          accountant: 403,
        },
      },
      {
        name: 'GET /institutions/current/branches',
        method: 'GET',
        path: '/institutions/current/branches',
        expected: {
          anonymous: 401,
          platformAdmin: 403,
          owner: 200,
          admin: 200,
          branchAdmin: 200,
          teacher: 200,
          ta: 200,
          student1: 200,
          student2: 200,
          parent: 200,
          accountant: 200,
        },
      },
      {
        name: 'POST /institutions/current/branches (invalid body)',
        method: 'POST',
        path: '/institutions/current/branches',
        body: {},
        expected: {
          anonymous: 401,
          platformAdmin: 403,
          owner: 400,
          admin: 400,
          branchAdmin: 403,
          teacher: 403,
          ta: 403,
          student1: 403,
          student2: 403,
          parent: 403,
          accountant: 403,
        },
      },

      // Guardians
      {
        name: 'POST /guardians/link-code (for student1)',
        method: 'POST',
        path: '/guardians/link-code',
        body: { studentUserId: student1.userId },
        expected: {
          anonymous: 401,
          platformAdmin: 403,
          owner: 201,
          admin: 201,
          branchAdmin: 201,
          teacher: 201,
          ta: 403,
          student1: 201,
          student2: 403,
          parent: 403,
          accountant: 403,
        },
      },
      {
        name: 'POST /guardians/link (invalid body)',
        method: 'POST',
        path: '/guardians/link',
        body: { code: 'BAD' },
        expected: { ...all(400), anonymous: 401 },
      },
      {
        name: 'POST /guardians/invites (for student1)',
        method: 'POST',
        path: '/guardians/invites',
        body: () => ({ studentUserId: student1.userId, guardianPhone: uniquePhone() }),
        expected: {
          anonymous: 401,
          platformAdmin: 403,
          owner: 201,
          admin: 201,
          branchAdmin: 201,
          teacher: 201,
          ta: 403,
          student1: 403,
          student2: 403,
          parent: 403,
          accountant: 403,
        },
      },
      {
        name: 'POST /guardians/invites/accept (invalid invite; email-only accounts have no matching phone)',
        method: 'POST',
        path: '/guardians/invites/accept',
        body: { guardianPhone: '+8801799999999', code: '000000' },
        expected: { ...all(403), anonymous: 401 },
      },
      {
        name: 'GET /guardians/children',
        method: 'GET',
        path: '/guardians/children',
        expected: {
          anonymous: 401,
          platformAdmin: 403,
          owner: 200,
          admin: 200,
          branchAdmin: 200,
          teacher: 200,
          ta: 200,
          student1: 200,
          student2: 200,
          parent: 200,
          accountant: 200,
        },
      },
      {
        name: 'GET /guardians/links',
        method: 'GET',
        path: '/guardians/links',
        expected: {
          anonymous: 401,
          platformAdmin: 403,
          owner: 200,
          admin: 200,
          branchAdmin: 200,
          teacher: 200,
          ta: 403,
          student1: 403,
          student2: 403,
          parent: 403,
          accountant: 403,
        },
      },

      // Onboarding
      {
        name: 'POST /onboarding/students (no file)',
        method: 'POST',
        path: '/onboarding/students',
        body: {},
        expected: {
          anonymous: 401,
          platformAdmin: 403,
          owner: 400,
          admin: 400,
          branchAdmin: 403,
          teacher: 403,
          ta: 403,
          student1: 403,
          student2: 403,
          parent: 403,
          accountant: 403,
        },
      },
      {
        name: 'GET /onboarding/jobs/:jobId',
        method: 'GET',
        path: `/onboarding/jobs/${randomJobId}`,
        expected: {
          anonymous: 401,
          platformAdmin: 403,
          owner: 404,
          admin: 404,
          branchAdmin: 403,
          teacher: 403,
          ta: 403,
          student1: 403,
          student2: 403,
          parent: 403,
          accountant: 403,
        },
      },
      {
        name: 'GET /onboarding/jobs/:jobId/report',
        method: 'GET',
        path: `/onboarding/jobs/${randomJobId}/report`,
        expected: {
          anonymous: 401,
          platformAdmin: 403,
          owner: 404,
          admin: 404,
          branchAdmin: 403,
          teacher: 403,
          ta: 403,
          student1: 403,
          student2: 403,
          parent: 403,
          accountant: 403,
        },
      },

      // Operator
      {
        name: 'POST /operator/impersonate',
        method: 'POST',
        path: '/operator/impersonate',
        body: { userId: student1.userId, institutionId: instA, reason: 'acceptance matrix' },
        expected: {
          anonymous: 401,
          platformAdmin: 200,
          owner: 403,
          admin: 403,
          branchAdmin: 403,
          teacher: 403,
          ta: 403,
          student1: 403,
          student2: 403,
          parent: 403,
          accountant: 403,
        },
      },
      {
        name: 'POST /operator/impersonate/end (empty body)',
        method: 'POST',
        path: '/operator/impersonate/end',
        body: {},
        expected: {
          anonymous: 401,
          platformAdmin: 400,
          owner: 403,
          admin: 403,
          branchAdmin: 403,
          teacher: 403,
          ta: 403,
          student1: 403,
          student2: 403,
          parent: 403,
          accountant: 403,
        },
      },

      // Grades / report cards
      {
        name: 'GET /grades/report-cards/:student1',
        method: 'GET',
        path: `/grades/report-cards/${student1.userId}`,
        expected: {
          anonymous: 401,
          platformAdmin: 403,
          owner: 200,
          admin: 200,
          branchAdmin: 200,
          teacher: 200,
          ta: 200,
          student1: 200,
          student2: 404,
          parent: 200,
          accountant: 403,
        },
      },
      {
        name: 'GET /grades/report-cards/:student2',
        method: 'GET',
        path: `/grades/report-cards/${student2.userId}`,
        expected: {
          anonymous: 401,
          platformAdmin: 403,
          owner: 200,
          admin: 200,
          branchAdmin: 404,
          teacher: 404,
          ta: 404,
          student1: 404,
          student2: 200,
          parent: 404,
          accountant: 403,
        },
      },
    ];

    for (const row of matrix) {
      for (const role of ROLE_KEYS) {
        const expected = row.expected[role];
        const body = typeof row.body === 'function' ? row.body(role) : row.body;
        const response = await call(row.method, row.path, {
          token: tokens[role],
          body,
        });
        check(
          `${row.name} [${role}] -> ${expected}`,
          response.status === expected,
          {
            status: response.status,
            expected,
            body: response.body,
          },
        );
        if (response.status >= 400) {
          check(
            `${row.name} [${role}] error is RFC 9457 problem+json`,
            (response.headers.get('content-type') ?? '').includes('application/problem+json'),
            response.headers.get('content-type'),
          );
        }
      }
    }

    // =========================================================================
    // 3. Report-card acceptance: 404 leak-free parent access + publication time
    // =========================================================================
    const gradeIds = (response: ApiResult): string[] =>
      ((response.body?.grades ?? []) as Array<{ id: string }>).map((grade) => grade.id).sort();
    const sorted = (...ids: string[]): string[] => [...ids].sort();
    const allStudent1Ids = sorted(gradePublished, gradeDraft, gradeFuture);

    const baselineStudent = await call('GET', `/grades/report-cards/${student1.userId}`, {
      token: student1Token,
    });
    const baselineParent = await call('GET', `/grades/report-cards/${student1.userId}`, {
      token: parentToken,
    });
    const baselineTeacher = await call('GET', `/grades/report-cards/${student1.userId}`, {
      token: teacherToken,
    });
    check(
      'report card: student sees only their own published grades (draft and future hidden)',
      baselineStudent.status === 200 &&
        JSON.stringify(gradeIds(baselineStudent)) === JSON.stringify([gradePublished]) &&
        baselineStudent.body?.studentUserId === student1.userId,
      baselineStudent.body,
    );
    check(
      'report card: parent sees only linked child published grades (draft and future hidden)',
      baselineParent.status === 200 &&
        JSON.stringify(gradeIds(baselineParent)) === JSON.stringify([gradePublished]) &&
        baselineParent.body?.studentUserId === student1.userId,
      baselineParent.body,
    );
    check(
      'report card: teacher sees all grades (including drafts) in their own section',
      baselineTeacher.status === 200 &&
        JSON.stringify(gradeIds(baselineTeacher)) === JSON.stringify(allStudent1Ids),
      baselineTeacher.body,
    );

    const parentGuess = await call('GET', `/grades/report-cards/${student2.userId}`, {
      token: parentToken,
    });
    check(
      'acceptance: a parent guessing another student\'s report-card ID gets 404',
      parentGuess.status === 404 &&
        parentGuess.body?.code === 'report_card_not_found' &&
        (parentGuess.headers.get('content-type') ?? '').includes('application/problem+json'),
      parentGuess.body,
    );
    const parentRandomGuess = await call(
      'GET',
      `/grades/report-cards/${randomUUID()}`,
      { token: parentToken },
    );
    const parentInvalidGuess = await call('GET', '/grades/report-cards/not-a-uuid', {
      token: parentToken,
    });
    const studentGuess = await call('GET', `/grades/report-cards/${student2.userId}`, {
      token: student1Token,
    });
    check(
      'report card: random, malformed and cross-student IDs fail closed with 404',
      parentRandomGuess.status === 404 &&
        parentRandomGuess.body?.code === 'report_card_not_found' &&
        parentInvalidGuess.status === 404 &&
        parentInvalidGuess.body?.code === 'report_card_not_found' &&
        studentGuess.status === 404 &&
        studentGuess.body?.code === 'report_card_not_found',
      {
        parentRandomGuess: parentRandomGuess.body,
        parentInvalidGuess: parentInvalidGuess.body,
        studentGuess: studentGuess.body,
      },
    );

    const setPublishedAt = async (
      gradeId: string,
      mode: 'null' | 'past' | 'recent' | 'future',
    ): Promise<void> => {
      const expression =
        mode === 'null'
          ? 'null'
          : mode === 'past'
            ? "now() - interval '1 hour'"
            : mode === 'recent'
              ? "now() - interval '5 seconds'"
              : "now() + interval '1 hour'";
      await adminDb.pool.query(`update grades set published_at = ${expression} where id = $1`, [
        gradeId,
      ]);
    };

    interface TimeCondition {
      label: string;
      published: 'null' | 'past' | 'recent' | 'future';
      draft: 'null' | 'past' | 'recent' | 'future';
      future: 'null' | 'past' | 'recent' | 'future';
      studentIds: string[];
    }

    const timeConditions: TimeCondition[] = [
      {
        label: 'unpublished: all grades have published_at = null',
        published: 'null',
        draft: 'null',
        future: 'null',
        studentIds: [],
      },
      {
        label: 'scheduled: published_at in the future is hidden',
        published: 'future',
        draft: 'null',
        future: 'future',
        studentIds: [],
      },
      {
        label: 'published in the past is visible',
        published: 'past',
        draft: 'null',
        future: 'future',
        studentIds: [gradePublished],
      },
      {
        label: 'draft published just now appears for students/parents',
        published: 'past',
        draft: 'recent',
        future: 'future',
        studentIds: sorted(gradePublished, gradeDraft),
      },
      {
        label: 'scheduled grade becomes visible once its time enters the past',
        published: 'past',
        draft: 'recent',
        future: 'past',
        studentIds: sorted(gradePublished, gradeDraft, gradeFuture),
      },
      {
        label: 'a published grade moved to the future disappears',
        published: 'future',
        draft: 'recent',
        future: 'past',
        studentIds: sorted(gradeDraft, gradeFuture),
      },
    ];

    for (const [index, condition] of timeConditions.entries()) {
      await setPublishedAt(gradePublished, condition.published);
      await setPublishedAt(gradeDraft, condition.draft);
      await setPublishedAt(gradeFuture, condition.future);

      const studentResponse = await call('GET', `/grades/report-cards/${student1.userId}`, {
        token: student1Token,
      });
      const parentResponse = await call('GET', `/grades/report-cards/${student1.userId}`, {
        token: parentToken,
      });
      const teacherResponse = await call('GET', `/grades/report-cards/${student1.userId}`, {
        token: teacherToken,
      });

      const studentOk =
        condition.studentIds.length === 0
          ? studentResponse.status === 404 &&
            studentResponse.body?.code === 'report_card_not_found'
          : studentResponse.status === 200 &&
            JSON.stringify(gradeIds(studentResponse)) ===
              JSON.stringify(condition.studentIds);
      const parentOk =
        condition.studentIds.length === 0
          ? parentResponse.status === 404 &&
            parentResponse.body?.code === 'report_card_not_found'
          : parentResponse.status === 200 &&
            JSON.stringify(gradeIds(parentResponse)) ===
              JSON.stringify(condition.studentIds);
      const teacherOk =
        teacherResponse.status === 200 &&
        JSON.stringify(gradeIds(teacherResponse)) === JSON.stringify(allStudent1Ids);

      check(
        `time condition #${index + 1} [${condition.label}]: student/parent visibility (${condition.studentIds.length === 0 ? '404 nothing' : condition.studentIds.length + ' grade(s)'})`,
        studentOk && parentOk,
        { student: studentResponse.body, parent: parentResponse.body },
      );
      check(
        `time condition #${index + 1} [${condition.label}]: staff still see all section grades`,
        teacherOk,
        teacherResponse.body,
      );

      if (index === 0) {
        check(
          'acceptance: unpublished grades return nothing to students/parents (404, no grade rows)',
          studentResponse.status === 404 &&
            parentResponse.status === 404 &&
            !Array.isArray(studentResponse.body?.grades) &&
            !Array.isArray(parentResponse.body?.grades),
          { student: studentResponse.body, parent: parentResponse.body },
        );
      }
    }
    // Restore the baseline fixture state.
    await setPublishedAt(gradePublished, 'past');
    await setPublishedAt(gradeDraft, 'null');
    await setPublishedAt(gradeFuture, 'future');
    const restoredStudent = await call('GET', `/grades/report-cards/${student1.userId}`, {
      token: student1Token,
    });
    check(
      'report card baseline is restored after time-condition checks',
      restoredStudent.status === 200 &&
        JSON.stringify(gradeIds(restoredStudent)) === JSON.stringify([gradePublished]),
      restoredStudent.body,
    );

    // =========================================================================
    // 4. RLS fail-closed: no app.institution_id -> zero rows
    // =========================================================================
    const tenantTables = [
      'institutions',
      'branches',
      'roles',
      'role_permissions',
      'memberships',
      'users',
      'refresh_tokens',
      'totp_secrets',
      'otp_codes',
      'guardian_links',
      'guardian_invites',
      'student_link_codes',
      'academic_sessions',
      'calendar_days',
      'courses',
      'sections',
      'section_staff',
      'enrollments',
      'exams',
      'grades',
      'storage_blobs',
      'upload_sessions',
      'uploads',
      'lesson_materials',
      'media_assets',
      'lessons',
      'media_renditions',
      'transcode_chunks',
      'transcripts',
      'impersonation_sessions',
      'audit_logs',
    ];

    const noContextCounts: Record<string, number> = {};
    for (const table of tenantTables) {
      const result = await runtimeDb.pool.query<{ n: number }>(
        `select count(*)::int as n from ${table}`,
      );
      noContextCounts[table] = result.rows[0]?.n ?? -1;
    }
    check(
      'acceptance RLS: every tenant/auth query without app.institution_id sees zero rows',
      Object.values(noContextCounts).every((count) => count === 0),
      noContextCounts,
    );

    const adminGradeCount = await adminDb.pool.query<{ n: number }>(
      'select count(*)::int as n from grades where institution_id = $1',
      [instA],
    );
    const adminInstitutionCount = await adminDb.pool.query<{ n: number }>(
      'select count(*)::int as n from institutions where id = $1',
      [instA],
    );
    check(
      'acceptance RLS: the same rows exist for the admin connection (zero rows are due to RLS, not an empty DB)',
      (adminGradeCount.rows[0]?.n ?? 0) === 4 &&
        (adminInstitutionCount.rows[0]?.n ?? 0) === 1,
      { grades: adminGradeCount.rows[0], institutions: adminInstitutionCount.rows[0] },
    );

    const wrongContextCounts: Record<string, number> = {};
    for (const table of tenantTables) {
      const client = await runtimeDb.pool.connect();
      try {
        await client.query('BEGIN');
        await client.query("select set_config('app.institution_id', $1, true)", [
          randomUUID(),
        ]);
        const result = await client.query<{ n: number }>(
          `select count(*)::int as n from ${table}`,
        );
        wrongContextCounts[table] = result.rows[0]?.n ?? -1;
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    }
    check(
      'acceptance RLS: a non-existent app.institution_id also sees zero rows',
      Object.values(wrongContextCounts).every((count) => count === 0),
      wrongContextCounts,
    );

    const contextClient = await runtimeDb.pool.connect();
    let contextGradeCount = -1;
    let contextInstitutionCount = -1;
    let contextSectionCount = -1;
    try {
      await contextClient.query('BEGIN');
      await contextClient.query(
        "select set_config('app.institution_id', $1, true), set_config('app.user_id', $2, true)",
        [instA, owner.userId],
      );
      contextGradeCount = (
        await contextClient.query<{ n: number }>('select count(*)::int as n from grades')
      ).rows[0]?.n as number;
      contextInstitutionCount = (
        await contextClient.query<{ n: number }>('select count(*)::int as n from institutions')
      ).rows[0]?.n as number;
      contextSectionCount = (
        await contextClient.query<{ n: number }>('select count(*)::int as n from sections')
      ).rows[0]?.n as number;
      await contextClient.query('COMMIT');
    } catch (error) {
      await contextClient.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      contextClient.release();
    }
    check(
      'acceptance RLS: with app.institution_id = tenant, only that tenant rows are visible',
      contextGradeCount === 4 && contextInstitutionCount === 1 && contextSectionCount === 2,
      { contextGradeCount, contextInstitutionCount, contextSectionCount },
    );
  } finally {
    try {
      await sleep(0);
      await clearRateLimits();
      for (const institutionId of createdInstitutionIds) {
        const keys = await scanKeys(redis, `learnloop:perm:*:${institutionId}:*`);
        if (keys.length > 0) await redis.del(...keys);
      }
      if (createdUserIds.length > 0) {
        await adminDb.pool.query(
          `delete from audit_logs
            where actor_user_id = any($1::uuid[])
               or impersonated_user_id = any($1::uuid[])`,
          [createdUserIds],
        );
      }
      if (createdInstitutionIds.length > 0) {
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
      if (createdPhones.length > 0) {
        await adminDb.pool.query('delete from otp_codes where phone = any($1::text[])', [
          createdPhones,
        ]);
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
    await runtimeDb.close().catch(() => undefined);
    await adminDb.close().catch(() => undefined);
  }

  console.log(`\nPhase 1 acceptance verification passed (${passed} checks).`);
}

main().catch((error: unknown) => {
  console.error('\nAcceptance verification failed:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});

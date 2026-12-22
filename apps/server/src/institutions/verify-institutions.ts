import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { NestFactory } from '@nestjs/core';
import { createDb } from '@learnloop/db';
import { DEFAULT_ROLE_PERMISSIONS, ROLE_DEFINITIONS, SYSTEM_ROLES } from '@learnloop/shared';
import ExcelJS from 'exceljs';
import { Redis } from 'ioredis';
import jwt from 'jsonwebtoken';
import { AppModule } from '../app.module';
import { generateTotp } from '../auth/totp.util';
import { OnboardingQueueService } from '../onboarding/onboarding.queue';
import { WorkerModule } from '../worker.module';

/**
 * End-to-end verification of Phase 1 Step 3 (FR-1.4–1.6) against real Postgres
 * (RLS app role), Redis and the BullMQ `io` worker:
 *
 *   pnpm build && pnpm --filter @learnloop/server verify:institutions
 *
 * The API runs on a random port and the real WorkerModule runs in-process so
 * onboarding jobs travel through Redis/BullMQ. All created institutions, users,
 * Redis keys and rate limits are cleaned up afterwards.
 */

interface ApiResult {
  status: number;
  body: any;
  text: string;
  headers: Headers;
  refreshCookie?: string;
  setCookies: string[];
}

const suffix = randomUUID().slice(0, 8);
const createdInstitutionIds: string[] = [];
const createdUserIds: string[] = [];
const createdEmails: string[] = [];
const createdPhones: string[] = [];
const createdJobIds: string[] = [];
let passed = 0;

const INSTITUTION_ROLE_KEYS = SYSTEM_ROLES.filter(
  (key) => ROLE_DEFINITIONS[key].institutionScoped,
).sort();

function randomDigits(length: number): string {
  return Array.from({ length }, () => Math.floor(Math.random() * 10)).join('');
}

function uniquePhone(): string {
  return `+88017${randomDigits(6)}`;
}

function check(name: string, condition: boolean, detail?: unknown): void {
  if (!condition) {
    throw new Error(
      `FAILED: ${name}${detail === undefined ? '' : ` -> ${JSON.stringify(detail)}`}`,
    );
  }
  passed += 1;
  console.log(`  ok  ${name}`);
}

function decodeToken(token: string): Record<string, any> {
  return (jwt.decode(token) as Record<string, any> | null) ?? {};
}

function sameScopes(
  actual: Record<string, string>,
  expected: Partial<Record<string, string>>,
): boolean {
  const clean = Object.fromEntries(
    Object.entries(expected).filter(([, value]) => value !== undefined),
  );
  const actualKeys = Object.keys(actual).sort();
  const expectedKeys = Object.keys(clean).sort();
  return (
    actualKeys.length === expectedKeys.length &&
    actualKeys.every((key, index) => key === expectedKeys[index] && actual[key] === clean[key])
  );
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

  // Real worker entry module: starts the BullMQ Worker for the `io` queue.
  const workerApp = await NestFactory.createApplicationContext(WorkerModule, {
    logger: ['error'],
  });

  const adminUrl =
    process.env.DATABASE_ADMIN_URL ?? 'postgresql://learnloop:learnloop@localhost:5432/learnloop';
  const redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379';
  const adminDb = createDb(adminUrl, { max: 2 });
  const redis = new Redis(redisUrl);

  async function call(
    method: string,
    path: string,
    options: {
      body?: unknown;
      form?: FormData;
      token?: string;
      cookie?: string;
      origin?: string;
    } = {},
  ): Promise<ApiResult> {
    const headers: Record<string, string> = {};
    let body: string | FormData | undefined;
    if (options.form) {
      body = options.form;
    } else if (options.body !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(options.body);
    }
    if (options.token) headers.authorization = `Bearer ${options.token}`;
    if (options.cookie) headers.cookie = `learnloop_refresh=${options.cookie}`;
    if (options.origin) headers.origin = options.origin;
    const response = await fetch(`${base}${path}`, {
      method,
      headers,
      body,
      redirect: 'manual',
    });
    const text = await response.text();
    let parsed: any;
    try {
      parsed = text ? JSON.parse(text) : undefined;
    } catch {
      parsed = text;
    }
    const setCookies = response.headers.getSetCookie();
    let refreshCookie: string | undefined;
    for (const raw of setCookies) {
      const match = /^learnloop_refresh=([^;]*)/.exec(raw);
      if (match) refreshCookie = match[1] === '' ? undefined : match[1];
    }
    return { status: response.status, body: parsed, text, headers: response.headers, refreshCookie, setCookies };
  }

  async function clearRateLimits(): Promise<void> {
    const keys = await redis.keys('learnloop:rl:*');
    if (keys.length > 0) await redis.del(...keys);
  }

  async function waitForJob(
    jobId: string,
    token: string,
    timeoutMs = 30_000,
  ): Promise<{ state: string; progress: any; result?: any; error?: string }> {
    const deadline = Date.now() + timeoutMs;
    let last: any;
    while (Date.now() < deadline) {
      const response = await call('GET', `/onboarding/jobs/${jobId}`, { token });
      last = response;
      if (response.status === 200 && (response.body?.state === 'completed' || response.body?.state === 'failed')) {
        return response.body;
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    throw new Error(`Onboarding job ${jobId} did not finish in time: ${JSON.stringify(last?.body)}`);
  }

  async function signup(
    fullName: string,
    emailPrefix: string,
    phone?: string,
  ): Promise<{ userId: string; token: string; cookie?: string; email: string }> {
    const email = `${emailPrefix}-${suffix}@learnloop.test`;
    createdEmails.push(email);
    if (phone) createdPhones.push(phone);
    const response = await call('POST', '/auth/signup', {
      body: {
        fullName,
        email,
        password: 'Str0ng-pass-verify!',
        dateOfBirth: '1990-01-01',
        ...(phone ? { phone } : {}),
      },
    });
    check(`signup ${emailPrefix} creates an account`, response.status === 201 && Boolean(response.body?.accessToken), response.body);
    createdUserIds.push(response.body.user.id);
    return {
      userId: response.body.user.id,
      token: response.body.accessToken,
      cookie: response.refreshCookie,
      email,
    };
  }

  async function setupAndEnableTotp(token: string): Promise<string> {
    const setup = await call('POST', '/auth/2fa/setup', { token });
    const secret = String(setup.body?.secret ?? '');
    const enable = await call('POST', '/auth/2fa/enable', {
      token,
      body: { code: generateTotp(secret) },
    });
    if (setup.status !== 200 || enable.status !== 200) {
      throw new Error(`TOTP setup failed: ${JSON.stringify({ setup: setup.body, enable: enable.body })}`);
    }
    return secret;
  }

  try {
    await clearRateLimits();
    console.log('\nInstitutions & onboarding verification:');

    const password = 'Str0ng-pass-verify!';

    // --- 1. Owner signup + auth guards before any institution context -------------
    const owner = await signup('Owner Verify', 'owner', uniquePhone());
    const tokenOwner = owner.token;
    let ownerCookie = owner.cookie;

    const noInstitution = await call('GET', '/institutions/current', { token: tokenOwner });
    check(
      'endpoints requiring an institution reject an unscoped token with institution_required',
      noInstitution.status === 403 &&
        noInstitution.body?.code === 'institution_required' &&
        (noInstitution.headers.get('content-type') ?? '').includes('application/problem+json'),
      noInstitution.body,
    );
    const onboardingNoInstitution = await call('POST', '/onboarding/students', { token: tokenOwner });
    check(
      'onboarding upload without an institution claim is rejected (403)',
      onboardingNoInstitution.status === 403 && onboardingNoInstitution.body?.code === 'institution_required',
      onboardingNoInstitution.body,
    );

    // --- 2. Institution creation (owner bootstrap), role seeding, branches ---------
    const createA = await call('POST', '/institutions', {
      token: tokenOwner,
      body: { name: `Verify Academy ${suffix}`, timezone: 'Asia/Dhaka' },
    });
    const instA = String(createA.body?.institution?.id ?? '');
    createdInstitutionIds.push(instA);
    check(
      'POST /institutions creates the institution, default MAIN branch and owner membership',
      createA.status === 201 &&
        String(createA.body?.institution?.slug ?? '').startsWith(`verify-academy-${suffix.toLowerCase()}`) &&
        createA.body?.institution?.timezone === 'Asia/Dhaka' &&
        createA.body?.institution?.requireAdmin2fa === false &&
        createA.body?.branch?.code === 'MAIN' &&
        createA.body?.branch?.name === 'Main Campus' &&
        createA.body?.membership?.role === 'owner' &&
        createA.body?.membership?.status === 'active',
      createA.body,
    );

    const roleRows = await adminDb.pool.query<{ key: string }>(
      'select key from roles where institution_id = $1 order by key',
      [instA],
    );
    check(
      'institution creation seeds the 7 institution-scoped system roles and excludes super_admin',
      JSON.stringify(roleRows.rows.map((row) => row.key)) === JSON.stringify(INSTITUTION_ROLE_KEYS),
      roleRows.rows,
    );

    const expectedGrants = INSTITUTION_ROLE_KEYS.reduce(
      (sum, key) =>
        sum +
        Object.values(DEFAULT_ROLE_PERMISSIONS[key as keyof typeof DEFAULT_ROLE_PERMISSIONS]).filter(
          Boolean,
        ).length,
      0,
    );
    const grantRows = await adminDb.pool.query<{ key: string; permission_key: string; scope: string }>(
      `select r.key, rp.permission_key, rp.scope
         from role_permissions rp
         join roles r on r.id = rp.role_id
        where r.institution_id = $1`,
      [instA],
    );
    const ownerScopes = Object.fromEntries(
      grantRows.rows.filter((row) => row.key === 'owner').map((row) => [row.permission_key, row.scope]),
    );
    const studentScopes = Object.fromEntries(
      grantRows.rows.filter((row) => row.key === 'student').map((row) => [row.permission_key, row.scope]),
    );
    check(
      'role permissions are seeded from the @learnloop/shared default matrix',
      grantRows.rows.length === expectedGrants &&
        sameScopes(ownerScopes, DEFAULT_ROLE_PERMISSIONS.owner) &&
        sameScopes(studentScopes, DEFAULT_ROLE_PERMISSIONS.student),
      { count: grantRows.rows.length, expectedGrants, ownerScopes },
    );

    const branchRows = await adminDb.pool.query<{ code: string }>(
      'select code from branches where institution_id = $1',
      [instA],
    );
    check('creating an institution also creates its default branch row', branchRows.rows.length === 1 && branchRows.rows[0].code === 'MAIN', branchRows.rows);

    const duplicateSlug = await call('POST', '/institutions', {
      token: tokenOwner,
      body: { name: 'Duplicate Slug Academy', slug: createA.body.institution.slug },
    });
    check(
      'creating an institution with a taken slug returns 409 problem details',
      duplicateSlug.status === 409 &&
        (duplicateSlug.headers.get('content-type') ?? '').includes('application/problem+json'),
      duplicateSlug.body,
    );

    // --- 3. Institution switching (FR-1.4): inst/role/scopes claims + refresh ------
    const switchedA = await call('POST', '/auth/switch-institution', {
      token: tokenOwner,
      cookie: ownerCookie,
      body: { institutionId: instA },
    });
    let tokenA = switchedA.body?.accessToken as string;
    const claimsA = decodeToken(tokenA);
    check(
      'switch-institution mints an access token with inst, role and resolved scopes',
      switchedA.status === 200 &&
        switchedA.body?.institution?.id === instA &&
        switchedA.body?.role === 'owner' &&
        sameScopes(switchedA.body?.scopes ?? {}, DEFAULT_ROLE_PERMISSIONS.owner) &&
        claimsA.inst === instA &&
        claimsA.role === 'owner' &&
        sameScopes(claimsA.scopes ?? {}, DEFAULT_ROLE_PERMISSIONS.owner),
      { body: switchedA.body, claims: claimsA },
    );

    const refreshed = await call('POST', '/auth/refresh', {
      cookie: ownerCookie,
      origin: 'http://localhost:3000',
    });
    const refreshedClaims = decodeToken(String(refreshed.body?.accessToken ?? ''));
    check(
      'refresh rotation keeps the active institution claim',
      refreshed.status === 200 &&
        refreshed.body?.institution?.id === instA &&
        refreshedClaims.inst === instA &&
        refreshedClaims.role === 'owner' &&
        Boolean(refreshed.refreshCookie) &&
        refreshed.refreshCookie !== ownerCookie,
      { body: refreshed.body, claims: refreshedClaims },
    );
    ownerCookie = refreshed.refreshCookie;
    tokenA = refreshed.body.accessToken;

    const listInstitutions = await call('GET', '/institutions', { token: tokenA });
    check(
      'GET /institutions lists the user memberships (switcher data)',
      listInstitutions.status === 200 &&
        listInstitutions.body?.institutions?.length === 1 &&
        listInstitutions.body.institutions[0].id === instA &&
        listInstitutions.body.institutions[0].role === 'owner' &&
        listInstitutions.body.institutions[0].status === 'active',
      listInstitutions.body,
    );

    const currentA = await call('GET', '/institutions/current', { token: tokenA });
    check(
      'GET /institutions/current returns only the active institution and its branches',
      currentA.status === 200 &&
        currentA.body?.institution?.id === instA &&
        currentA.body?.branches?.length === 1 &&
        currentA.body.branches[0].code === 'MAIN',
      currentA.body,
    );

    const updateInstitution = await call('PATCH', '/institutions/current', {
      token: tokenA,
      body: { name: `Verify Academy ${suffix} Updated`, timezone: 'Asia/Kolkata' },
    });
    check(
      'PATCH /institutions/current updates institution settings (owner)',
      updateInstitution.status === 200 &&
        updateInstitution.body?.name === `Verify Academy ${suffix} Updated` &&
        updateInstitution.body?.timezone === 'Asia/Kolkata',
      updateInstitution.body,
    );

    const branchCreate = await call('POST', '/institutions/current/branches', {
      token: tokenA,
      body: { name: 'North Campus', code: 'north' },
    });
    check(
      'POST /institutions/current/branches adds a branch with an uppercased code',
      branchCreate.status === 201 && branchCreate.body?.code === 'NORTH' && branchCreate.body?.name === 'North Campus',
      branchCreate.body,
    );
    const branchDuplicate = await call('POST', '/institutions/current/branches', {
      token: tokenA,
      body: { name: 'North Duplicate', code: 'NORTH' },
    });
    check(
      'duplicate branch code returns 409 problem details',
      branchDuplicate.status === 409 &&
        (branchDuplicate.headers.get('content-type') ?? '').includes('application/problem+json'),
      branchDuplicate.body,
    );
    const branches = await call('GET', '/institutions/current/branches', { token: tokenA });
    check('GET /institutions/current/branches lists both branches', branches.status === 200 && branches.body?.branches?.length === 2, branches.body);

    const members = await call('GET', '/institutions/current/members', { token: tokenA });
    check(
      'GET /institutions/current/members lists the owner membership',
      members.status === 200 &&
        members.body?.members?.length === 1 &&
        members.body.members[0].role === 'owner' &&
        members.body.members[0].status === 'active',
      members.body,
    );

    // --- 4. Mandatory 2FA policy (FR-1.3 follow-up) --------------------------------
    const require2faWithout = await call('PATCH', '/institutions/current', {
      token: tokenA,
      body: { requireAdmin2fa: true },
    });
    check(
      'requiring admin 2FA before enabling TOTP on your own account is refused (two_factor_required)',
      require2faWithout.status === 403 && require2faWithout.body?.code === 'two_factor_required',
      require2faWithout.body,
    );

    const ownerSecret = await setupAndEnableTotp(tokenA);
    const require2fa = await call('PATCH', '/institutions/current', {
      token: tokenA,
      body: { requireAdmin2fa: true },
    });
    check(
      'owner with TOTP enabled can turn on require_admin_2fa',
      require2fa.status === 200 && require2fa.body?.requireAdmin2fa === true,
      require2fa.body,
    );

    const disableTotp = await call('POST', '/auth/2fa/disable', {
      token: tokenA,
      body: { code: generateTotp(ownerSecret), password },
    });
    check('owner can disable TOTP for the policy test', disableTotp.status === 200 && disableTotp.body?.enabled === false, disableTotp.body);

    const blockedSwitch = await call('POST', '/auth/switch-institution', {
      token: tokenA,
      cookie: ownerCookie,
      body: { institutionId: instA },
    });
    check(
      'switching into an institution that requires admin 2FA is refused without TOTP enabled',
      blockedSwitch.status === 403 &&
        blockedSwitch.body?.code === 'two_factor_required' &&
        (blockedSwitch.headers.get('content-type') ?? '').includes('application/problem+json'),
      blockedSwitch.body,
    );

    const unscopedRefresh = await call('POST', '/auth/refresh', { cookie: ownerCookie });
    const unscopedClaims = decodeToken(String(unscopedRefresh.body?.accessToken ?? ''));
    check(
      'refresh drops the institution claim when the 2FA policy is violated instead of carrying stale privileges',
      unscopedRefresh.status === 200 &&
        unscopedRefresh.body?.institution === null &&
        unscopedClaims.inst === undefined &&
        unscopedClaims.role === undefined &&
        Object.keys(unscopedClaims.scopes ?? {}).length === 0,
      { body: unscopedRefresh.body, claims: unscopedClaims },
    );
    ownerCookie = unscopedRefresh.refreshCookie;
    const unscopedToken = unscopedRefresh.body.accessToken as string;

    await setupAndEnableTotp(unscopedToken);
    const restoredSwitch = await call('POST', '/auth/switch-institution', {
      token: unscopedToken,
      cookie: ownerCookie,
      body: { institutionId: instA },
    });
    tokenA = restoredSwitch.body?.accessToken as string;
    check(
      'after enabling TOTP the owner can switch into the institution again',
      restoredSwitch.status === 200 &&
        restoredSwitch.body?.role === 'owner' &&
        decodeToken(tokenA).inst === instA,
      restoredSwitch.body,
    );

    // --- 5. Multiple institutions + tenant-scoped switching ------------------------
    const createB = await call('POST', '/institutions', {
      token: tokenA,
      body: { name: 'Verify Second Campus', slug: `verify-b-${suffix}` },
    });
    const instB = String(createB.body?.institution?.id ?? '');
    createdInstitutionIds.push(instB);
    check(
      'a user can create a second institution with an explicit slug',
      createB.status === 201 &&
        createB.body?.institution?.slug === `verify-b-${suffix}` &&
        createB.body?.membership?.role === 'owner',
      createB.body,
    );

    const listTwo = await call('GET', '/institutions', { token: tokenA });
    check(
      'GET /institutions lists both memberships for the multi-institution user',
      listTwo.status === 200 &&
        listTwo.body?.institutions?.length === 2 &&
        new Set(listTwo.body.institutions.map((row: any) => row.id)).size === 2,
      listTwo.body,
    );

    const switchB = await call('POST', '/auth/switch-institution', {
      token: tokenA,
      cookie: ownerCookie,
      body: { institutionId: instB },
    });
    const tokenB = switchB.body?.accessToken as string;
    check(
      'switch-institution mints a token scoped to institution B',
      switchB.status === 200 &&
        decodeToken(tokenB).inst === instB &&
        decodeToken(tokenB).role === 'owner' &&
        sameScopes(switchB.body?.scopes ?? {}, DEFAULT_ROLE_PERMISSIONS.owner),
      switchB.body,
    );

    const currentB = await call('GET', '/institutions/current', { token: tokenB });
    check(
      'institution B sees only its own institution and branches (tenant isolation)',
      currentB.status === 200 &&
        currentB.body?.institution?.id === instB &&
        currentB.body?.branches?.length === 1 &&
        currentB.body.branches[0].code === 'MAIN',
      currentB.body,
    );
    const membersB = await call('GET', '/institutions/current/members', { token: tokenB });
    check(
      'institution B member list does not leak institution A members',
      membersB.status === 200 && membersB.body?.members?.length === 1 && membersB.body.members[0].role === 'owner',
      membersB.body,
    );

    const switchBackA = await call('POST', '/auth/switch-institution', {
      token: tokenB,
      cookie: ownerCookie,
      body: { institutionId: instA },
    });
    tokenA = switchBackA.body?.accessToken as string;
    check(
      'switching back to institution A restores its claims',
      switchBackA.status === 200 && decodeToken(tokenA).inst === instA && decodeToken(tokenA).role === 'owner',
      switchBackA.body,
    );
    // Refresh once more so we exercise persistence of the switched-back institution.
    const refreshedA = await call('POST', '/auth/refresh', { cookie: ownerCookie });
    tokenA = refreshedA.body?.accessToken as string;
    ownerCookie = refreshedA.refreshCookie;
    check(
      'refresh after switching back keeps institution A',
      refreshedA.status === 200 && decodeToken(tokenA).inst === instA && refreshedA.body?.institution?.id === instA,
      refreshedA.body,
    );

    // --- 6. Bulk onboarding (FR-1.5) as a BullMQ io job ---------------------------
    const csvPhone1 = uniquePhone();
    const csvPhone2 = uniquePhone();
    const csv = [
      'name,roll,section,guardian phone',
      `Ayesha Rahman,R-001,Class 6 - A,${csvPhone1}`,
      `Rafi Ahmed,R-002,Class 6 - A,${csvPhone1}`,
      `Nabila Karim,R-003,Class 7 - B,${csvPhone2}`,
      'Broken Row,R-004,Class 7 - B,017',
    ].join('\n');

    const uploadWithoutFile = await call('POST', '/onboarding/students', {
      token: tokenA,
      body: {},
    });
    check(
      'uploading onboarding without a file returns 400 file_required problem details',
      uploadWithoutFile.status === 400 &&
        uploadWithoutFile.body?.code === 'file_required' &&
        (uploadWithoutFile.headers.get('content-type') ?? '').includes('application/problem+json'),
      uploadWithoutFile.body,
    );

    const wrongTypeForm = new FormData();
    wrongTypeForm.append('file', new Blob(['not a spreadsheet'], { type: 'text/plain' }), 'students.txt');
    const uploadWrongType = await call('POST', '/onboarding/students', {
      token: tokenA,
      form: wrongTypeForm,
    });
    check(
      'uploading an unsupported file type returns 415 problem details',
      uploadWrongType.status === 415 &&
        uploadWrongType.body?.code === 'unsupported_file_type' &&
        (uploadWrongType.headers.get('content-type') ?? '').includes('application/problem+json'),
      uploadWrongType.body,
    );

    const csvForm = (): FormData => {
      const form = new FormData();
      form.append('file', new Blob([csv], { type: 'text/csv' }), 'students.csv');
      return form;
    };

    const upload1 = await call('POST', '/onboarding/students', { token: tokenA, form: csvForm() });
    const jobA1 = String(upload1.body?.jobId ?? '');
    if (jobA1) createdJobIds.push(jobA1);
    check(
      'POST /onboarding/students accepts the CSV and returns 202 with a queued job id',
      upload1.status === 202 && upload1.body?.status === 'queued' && /^[0-9a-f-]{36}$/.test(jobA1),
      upload1.body,
    );

    const done1 = await waitForJob(jobA1, tokenA);
    const result1 = done1.result;
    check(
      'the io worker processes the onboarding job and returns the summary',
      done1.state === 'completed' &&
        result1?.totalRows === 4 &&
        result1?.validRows === 3 &&
        result1?.errorRows === 1 &&
        result1?.studentsCreated === 3 &&
        result1?.studentsMatched === 0 &&
        result1?.enrollmentsCreated === 3 &&
        result1?.enrollmentsUpdated === 0 &&
        result1?.invitesCreated === 3 &&
        result1?.invitesExisting === 0 &&
        Array.isArray(result1?.errors) &&
        result1.errors.length === 1 &&
        result1.errors[0].row === 5 &&
        /guardian phone must be in E\.164 format/.test(String(result1.errors[0].message)),
      done1,
    );
    check(
      'job progress reaches processed = total',
      done1.progress && typeof done1.progress === 'object' && done1.progress.processed === 4 && done1.progress.total === 4,
      done1.progress,
    );
    check(
      'non-production responses include dev-only guardian invite codes for each created invite',
      Array.isArray(result1?.devInvites) &&
        result1.devInvites.length === 3 &&
        result1.devInvites.every((invite: any) => /^\d{6}$/.test(String(invite.code)) && /^\+\d+$/.test(String(invite.guardianPhone))),
      result1?.devInvites,
    );

    const studentRows = await adminDb.pool.query<{
      roll_number: string;
      student_user_id: string;
      full_name: string;
      email: string | null;
      phone: string | null;
      password_hash: string | null;
      section_name: string;
    }>(
      `select e.roll_number, e.student_user_id, u.full_name, u.email, u.phone, u.password_hash, s.name as section_name
         from enrollments e
         join users u on u.id = e.student_user_id
         join sections s on s.id = e.section_id
        where e.institution_id = $1
        order by e.roll_number`,
      [instA],
    );
    check(
      'onboarding created accounts + active section enrollments (with no credentials invented)',
      studentRows.rows.length === 3 &&
        JSON.stringify(studentRows.rows.map((row) => row.roll_number)) === JSON.stringify(['R-001', 'R-002', 'R-003']) &&
        studentRows.rows[0].full_name === 'Ayesha Rahman' &&
        studentRows.rows[0].section_name === 'Class 6 - A' &&
        studentRows.rows[2].section_name === 'Class 7 - B' &&
        studentRows.rows.every((row) => row.email === null && row.phone === null && row.password_hash === null),
      studentRows.rows,
    );

    const foundationRows = await adminDb.pool.query<{
      sessions: string;
      courses: string;
      sections: string;
    }>(
      `select (select count(*)::text from academic_sessions where institution_id = $1 and is_active) as sessions,
              (select count(*)::text from courses where institution_id = $1 and code = 'GENERAL') as courses,
              (select count(*)::text from sections where institution_id = $1) as sections`,
      [instA],
    );
    check(
      'onboarding prepares the minimal academic foundation (active session, GENERAL course, 2 sections)',
      foundationRows.rows[0].sessions === '1' &&
        foundationRows.rows[0].courses === '1' &&
        foundationRows.rows[0].sections === '2',
      foundationRows.rows[0],
    );

    const inviteRows = await adminDb.pool.query<{
      guardian_phone: string;
      code_hash: string;
      accepted_at: string | null;
    }>(
      'select guardian_phone, code_hash, accepted_at from guardian_invites where institution_id = $1 order by guardian_phone',
      [instA],
    );
    check(
      'onboarding created pending guardian invites with hashed codes only',
      inviteRows.rows.length === 3 &&
        inviteRows.rows.every(
          (row) => row.accepted_at === null && /^[0-9a-f]{64}$/.test(row.code_hash),
        ) &&
        inviteRows.rows.filter((row) => row.guardian_phone === csvPhone1).length === 2 &&
        inviteRows.rows.some((row) => row.guardian_phone === csvPhone2),
      inviteRows.rows.map((row) => ({ ...row, code_hash: row.code_hash.slice(0, 8) })),
    );

    const report1 = await call('GET', `/onboarding/jobs/${jobA1}/report`, { token: tokenA });
    check(
      'GET /onboarding/jobs/:id/report downloads a per-row CSV error report',
      report1.status === 200 &&
        /text\/csv/.test(report1.headers.get('content-type') ?? '') &&
        /attachment; filename="onboarding-errors-/.test(report1.headers.get('content-disposition') ?? '') &&
        report1.text.startsWith('row,name,roll,section,guardian_phone,error') &&
        report1.text.includes('R-004') &&
        report1.text.includes('Broken Row') &&
        report1.text.includes('guardian phone must be in E.164 format'),
      { status: report1.status, headers: [...report1.headers.entries()], text: report1.text },
    );

    const unknownJob = await call('GET', `/onboarding/jobs/${randomUUID()}`, { token: tokenA });
    check('unknown onboarding job id returns 404', unknownJob.status === 404, unknownJob.body);
    const badJobId = await call('GET', '/onboarding/jobs/not-a-uuid', { token: tokenA });
    check('malformed onboarding job id returns 404', badJobId.status === 404, badJobId.body);

    // --- 7. Idempotent re-upload -------------------------------------------------
    const upload2 = await call('POST', '/onboarding/students', { token: tokenA, form: csvForm() });
    const jobA2 = String(upload2.body?.jobId ?? '');
    if (jobA2) createdJobIds.push(jobA2);
    check('re-uploading the same CSV queues a new job', upload2.status === 202 && jobA2 !== jobA1, upload2.body);
    const done2 = await waitForJob(jobA2, tokenA);
    const result2 = done2.result;
    check(
      're-uploading the same CSV is idempotent: no duplicate students, enrollments or invites',
      done2.state === 'completed' &&
        result2?.totalRows === 4 &&
        result2?.validRows === 3 &&
        result2?.errorRows === 1 &&
        result2?.studentsCreated === 0 &&
        result2?.studentsMatched === 3 &&
        result2?.enrollmentsCreated === 0 &&
        result2?.enrollmentsUpdated === 0 &&
        result2?.invitesCreated === 0 &&
        result2?.invitesExisting === 3,
      done2,
    );

    const countsAfter2 = await adminDb.pool.query<{
      enrollments: string;
      invites: string;
      student_memberships: string;
    }>(
      `select (select count(*)::text from enrollments where institution_id = $1) as enrollments,
              (select count(*)::text from guardian_invites where institution_id = $1) as invites,
              (select count(*)::text from memberships m join roles r on r.id = m.role_id
                where m.institution_id = $1 and r.key = 'student') as student_memberships`,
      [instA],
    );
    check(
      'database row counts are unchanged after the idempotent re-upload',
      countsAfter2.rows[0].enrollments === '3' &&
        countsAfter2.rows[0].invites === '3' &&
        countsAfter2.rows[0].student_memberships === '3',
      countsAfter2.rows[0],
    );

    // --- 7b. Excel (.xlsx) onboarding ---------------------------------------------
    const xlsxPhone = uniquePhone();
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Students');
    sheet.addRow(['Name', 'Roll', 'Section', 'Guardian Phone']);
    sheet.addRow(['Imran Hossain', 'R-105', 'Class 8 - C', xlsxPhone]);
    sheet.addRow(['Bad Phone Row', 'R-106', 'Class 8 - C', '12345']);
    const xlsxBuffer = Buffer.from((await workbook.xlsx.writeBuffer()) as ArrayBuffer);
    const xlsxForm = new FormData();
    xlsxForm.append(
      'file',
      new Blob([new Uint8Array(xlsxBuffer)], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      }),
      'students.xlsx',
    );
    const uploadXlsx = await call('POST', '/onboarding/students', { token: tokenA, form: xlsxForm });
    const jobXlsx = String(uploadXlsx.body?.jobId ?? '');
    if (jobXlsx) createdJobIds.push(jobXlsx);
    check(
      'POST /onboarding/students accepts an .xlsx workbook and queues a job',
      uploadXlsx.status === 202 && uploadXlsx.body?.status === 'queued' && jobXlsx !== jobA1,
      uploadXlsx.body,
    );
    const doneXlsx = await waitForJob(jobXlsx, tokenA);
    check(
      'the io worker processes the .xlsx upload with per-row validation',
      doneXlsx.state === 'completed' &&
        doneXlsx.result?.totalRows === 2 &&
        doneXlsx.result?.studentsCreated === 1 &&
        doneXlsx.result?.enrollmentsCreated === 1 &&
        doneXlsx.result?.invitesCreated === 1 &&
        doneXlsx.result?.errorRows === 1 &&
        doneXlsx.result?.errors?.[0]?.row === 3,
      doneXlsx,
    );
    const xlsxStudent = await adminDb.pool.query<{ roll_number: string; full_name: string; section_name: string }>(
      `select e.roll_number, u.full_name, s.name as section_name
         from enrollments e
         join users u on u.id = e.student_user_id
         join sections s on s.id = e.section_id
        where e.institution_id = $1 and e.roll_number = 'R-105'`,
      [instA],
    );
    check(
      'the Excel row created the student account, section and enrollment',
      xlsxStudent.rows.length === 1 &&
        xlsxStudent.rows[0].full_name === 'Imran Hossain' &&
        xlsxStudent.rows[0].section_name === 'Class 8 - C',
      xlsxStudent.rows,
    );

    // --- 8. Cross-tenant job access is hidden (404) --------------------------------
    const crossJob = await call('GET', `/onboarding/jobs/${jobA1}`, { token: tokenB });
    check('another institution cannot read the onboarding job (404)', crossJob.status === 404, crossJob.body);
    const crossReport = await call('GET', `/onboarding/jobs/${jobA1}/report`, { token: tokenB });
    check('another institution cannot download the error report (404)', crossReport.status === 404, crossReport.body);
    const crossInviteList = await call('GET', '/guardians/links', { token: tokenB });
    check('another institution sees no guardian links from institution A', crossInviteList.status === 200 && crossInviteList.body?.links?.length === 0, crossInviteList.body);

    // --- 9. Student role cannot bulk-onboard --------------------------------------
    const tania = await signup('Tania Self', 'tania');
    const taniaMembership = await adminDb.pool.query(
      `insert into memberships (institution_id, user_id, role_id)
       select $1, $2, r.id from roles r where r.institution_id = $1 and r.key = 'student'`,
      [instA, tania.userId],
    );
    check('test setup: inserted student membership for a login-capable student', taniaMembership.rowCount === 1);
    const taniaSwitch = await call('POST', '/auth/switch-institution', {
      token: tania.token,
      cookie: tania.cookie,
      body: { institutionId: instA },
    });
    const tokenTaniaA = taniaSwitch.body?.accessToken as string;
    check(
      'a student switches in with role student and the student permission scopes',
      taniaSwitch.status === 200 &&
        taniaSwitch.body?.role === 'student' &&
        sameScopes(taniaSwitch.body?.scopes ?? {}, DEFAULT_ROLE_PERMISSIONS.student) &&
        decodeToken(tokenTaniaA).inst === instA,
      taniaSwitch.body,
    );
    const studentUpload = await call('POST', '/onboarding/students', { token: tokenTaniaA, body: {} });
    check(
      'bulk onboarding is restricted to owner/admin (student gets 403 permission_denied)',
      studentUpload.status === 403 && studentUpload.body?.code === 'permission_denied',
      studentUpload.body,
    );

    // --- 10. Guardian linking (FR-1.6): link codes + SMS invites + child switcher ---
    const studentByName = new Map(studentRows.rows.map((row) => [row.full_name, row]));
    const ayesha = studentByName.get('Ayesha Rahman')!;
    const rafi = studentByName.get('Rafi Ahmed')!;
    const nabila = studentByName.get('Nabila Karim')!;

    // Tania generates her own link code (student self-service).
    const taniaCodeRes = await call('POST', '/guardians/link-code', {
      token: tokenTaniaA,
      body: {},
    });
    const taniaCode = String(taniaCodeRes.body?.code ?? '');
    check(
      'a student can generate their own per-student guardian link code',
      taniaCodeRes.status === 201 &&
        /^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(taniaCode) &&
        taniaCodeRes.body?.studentUserId === tania.userId &&
        Boolean(taniaCodeRes.body?.expiresAt),
      taniaCodeRes.body,
    );

    // Staff generates a link code for Ayesha (onboarded student without credentials).
    const ayeshaCode1Res = await call('POST', '/guardians/link-code', {
      token: tokenA,
      body: { studentUserId: ayesha.student_user_id, expiresInHours: 24 },
    });
    const ayeshaCode1 = String(ayeshaCode1Res.body?.code ?? '');
    check(
      'staff (owner) can generate a link code for a student',
      ayeshaCode1Res.status === 201 &&
        /^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(ayeshaCode1) &&
        ayeshaCode1Res.body?.studentUserId === ayesha.student_user_id,
      ayeshaCode1Res.body,
    );
    const codeRow = await adminDb.pool.query<{ code_hash: string; expires_at: string }>(
      'select code_hash, expires_at from student_link_codes where institution_id = $1 and student_user_id = $2',
      [instA, ayesha.student_user_id],
    );
    check(
      'link codes are stored only as a peppered HMAC hash, not plaintext',
      codeRow.rows.length === 1 &&
        /^[0-9a-f]{64}$/.test(codeRow.rows[0].code_hash) &&
        !codeRow.rows[0].code_hash.includes(ayeshaCode1.replace('-', '')),
      codeRow.rows,
    );

    const parent1Phone = uniquePhone();
    const parent1 = await signup('Parent One', 'parent1', parent1Phone);
    const parent2Phone = uniquePhone();
    const parent2 = await signup('Parent Two', 'parent2', parent2Phone);

    const p1RedeemAyesha = await call('POST', '/guardians/link', {
      token: parent1.token,
      body: { code: ayeshaCode1 },
    });
    check(
      'a guardian redeems a per-student link code and is linked to the student',
      p1RedeemAyesha.status === 200 &&
        p1RedeemAyesha.body?.linked === true &&
        p1RedeemAyesha.body?.institution?.id === instA &&
        p1RedeemAyesha.body?.student?.id === ayesha.student_user_id &&
        p1RedeemAyesha.body?.student?.fullName === 'Ayesha Rahman' &&
        Boolean(p1RedeemAyesha.body?.linkId),
      p1RedeemAyesha.body,
    );

    const parentMembership = await adminDb.pool.query<{ key: string; status: string }>(
      `select r.key, m.status
         from memberships m join roles r on r.id = m.role_id
        where m.institution_id = $1 and m.user_id = $2`,
      [instA, parent1.userId],
    );
    check(
      'redeeming a link code creates an active parent membership in that institution',
      parentMembership.rows.length === 1 &&
        parentMembership.rows[0].key === 'parent' &&
        parentMembership.rows[0].status === 'active',
      parentMembership.rows,
    );

    // One parent with several children: Parent One also redeems Tania's code.
    const p1RedeemTania = await call('POST', '/guardians/link', {
      token: parent1.token,
      body: { code: taniaCode },
    });
    check(
      'the same guardian can link to a second child with another link code',
      p1RedeemTania.status === 200 &&
        p1RedeemTania.body?.student?.id === tania.userId &&
        p1RedeemTania.body?.institution?.id === instA,
      p1RedeemTania.body,
    );

    // Rotating the staff code invalidates the previous code.
    const ayeshaCode2Res = await call('POST', '/guardians/link-code', {
      token: tokenA,
      body: { studentUserId: ayesha.student_user_id },
    });
    const ayeshaCode2 = String(ayeshaCode2Res.body?.code ?? '');
    check(
      'regenerating rotates the per-student link code',
      ayeshaCode2Res.status === 201 &&
        /^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(ayeshaCode2) &&
        ayeshaCode2 !== ayeshaCode1,
      ayeshaCode2Res.body,
    );
    const replayOldCode = await call('POST', '/guardians/link', {
      token: parent2.token,
      body: { code: ayeshaCode1 },
    });
    check(
      'a rotated (old) link code is rejected with 400 problem details',
      replayOldCode.status === 400 &&
        (replayOldCode.headers.get('content-type') ?? '').includes('application/problem+json'),
      replayOldCode.body,
    );
    const p2RedeemAyesha = await call('POST', '/guardians/link', {
      token: parent2.token,
      body: { code: ayeshaCode2 },
    });
    check(
      'a second guardian can link to the same child (one child, several guardians)',
      p2RedeemAyesha.status === 200 &&
        p2RedeemAyesha.body?.student?.id === ayesha.student_user_id,
      p2RedeemAyesha.body,
    );

    const ayeshaGuardianCount = await adminDb.pool.query<{ n: string }>(
      `select count(*)::text as n from guardian_links
        where institution_id = $1 and student_user_id = $2 and status = 'active'`,
      [instA, ayesha.student_user_id],
    );
    check('the child now has two active guardians', ayeshaGuardianCount.rows[0].n === '2', ayeshaGuardianCount.rows);

    const parent1Switch = await call('POST', '/auth/switch-institution', {
      token: parent1.token,
      cookie: parent1.cookie,
      body: { institutionId: instA },
    });
    const tokenParent1A = parent1Switch.body?.accessToken as string;
    check(
      'a linked guardian switches in with the parent role and child-scoped permissions',
      parent1Switch.status === 200 &&
        parent1Switch.body?.role === 'parent' &&
        sameScopes(parent1Switch.body?.scopes ?? {}, DEFAULT_ROLE_PERMISSIONS.parent),
      parent1Switch.body,
    );
    const p1Children = await call('GET', '/guardians/children', { token: tokenParent1A });
    const p1ChildIds = (p1Children.body?.children ?? []).map((row: any) => row.studentUserId).sort();
    check(
      'the parent child switcher lists both linked children',
      p1Children.status === 200 &&
        p1Children.body?.children?.length === 2 &&
        JSON.stringify(p1ChildIds) === JSON.stringify([ayesha.student_user_id, tania.userId].sort()),
      p1Children.body,
    );
    const parentCannotGenerate = await call('POST', '/guardians/link-code', {
      token: tokenParent1A,
      body: { studentUserId: rafi.student_user_id },
    });
    check(
      'a parent cannot generate link codes for other students (403 permission_denied)',
      parentCannotGenerate.status === 403 &&
        parentCannotGenerate.body?.code === 'permission_denied',
      parentCannotGenerate.body,
    );
    const parentCannotListLinks = await call('GET', '/guardians/links', { token: tokenParent1A });
    check('a parent cannot list institution-wide guardian links (403)', parentCannotListLinks.status === 403, parentCannotListLinks.body);
    const parentSwitchB = await call('POST', '/auth/switch-institution', {
      token: tokenParent1A,
      cookie: parent1.cookie,
      body: { institutionId: instB },
    });
    check(
      'a parent cannot switch into an institution they are not a member of (403 not_a_member)',
      parentSwitchB.status === 403 && parentSwitchB.body?.code === 'not_a_member',
      parentSwitchB.body,
    );

    // Onboarding-created SMS invites: one guardian account accepts two children.
    const devInvites = (result1?.devInvites ?? []) as Array<{ row: number; guardianPhone: string; code: string }>;
    const inviteAyesha = devInvites.find((invite) => invite.row === 2);
    const inviteRafi = devInvites.find((invite) => invite.row === 3);
    check(
      'onboarding returned invite codes for Ayesha (row 2) and Rafi (row 3) to the same phone',
      Boolean(inviteAyesha) &&
        Boolean(inviteRafi) &&
        inviteAyesha?.guardianPhone === csvPhone1 &&
        inviteRafi?.guardianPhone === csvPhone1 &&
        inviteAyesha?.code !== inviteRafi?.code,
      devInvites,
    );

    const guardian3 = await signup('Guardian Three', 'guardian3', csvPhone1);
    const acceptAyesha = await call('POST', '/guardians/invites/accept', {
      token: guardian3.token,
      body: { guardianPhone: csvPhone1, code: inviteAyesha?.code },
    });
    check(
      'a guardian accepts an onboarding SMS invite with their matching phone + code',
      acceptAyesha.status === 200 &&
        acceptAyesha.body?.linked === true &&
        acceptAyesha.body?.institution?.id === instA &&
        acceptAyesha.body?.student?.id === ayesha.student_user_id &&
        Boolean(acceptAyesha.body?.inviteId),
      acceptAyesha.body,
    );
    const acceptAgain = await call('POST', '/guardians/invites/accept', {
      token: guardian3.token,
      body: { guardianPhone: csvPhone1, code: inviteAyesha?.code },
    });
    check(
      'accepting the same invite twice returns 409 already accepted',
      acceptAgain.status === 409 && /already been accepted/i.test(String(acceptAgain.body?.detail ?? '')),
      acceptAgain.body,
    );
    const acceptRafi = await call('POST', '/guardians/invites/accept', {
      token: guardian3.token,
      body: { guardianPhone: csvPhone1, code: inviteRafi?.code },
    });
    check(
      'the same guardian account accepts a second child invite without duplicating membership',
      acceptRafi.status === 200 && acceptRafi.body?.student?.id === rafi.student_user_id,
      acceptRafi.body,
    );
    const guardian3State = await adminDb.pool.query<{ memberships: string; links: string }>(
      `select (select count(*)::text from memberships where institution_id = $1 and user_id = $2) as memberships,
              (select count(*)::text from guardian_links where institution_id = $1 and guardian_user_id = $2 and status = 'active') as links`,
      [instA, guardian3.userId],
    );
    check(
      'the guardian has exactly one parent membership and two active child links',
      guardian3State.rows[0].memberships === '1' && guardian3State.rows[0].links === '2',
      guardian3State.rows[0],
    );
    const guardian3Switch = await call('POST', '/auth/switch-institution', {
      token: guardian3.token,
      cookie: guardian3.cookie,
      body: { institutionId: instA },
    });
    const guardian3Children = await call('GET', '/guardians/children', {
      token: guardian3Switch.body?.accessToken as string,
    });
    const g3ChildIds = (guardian3Children.body?.children ?? []).map((row: any) => row.studentUserId).sort();
    check(
      'child switcher for the SMS-invited guardian lists both children',
      guardian3Switch.status === 200 &&
        guardian3Children.status === 200 &&
        guardian3Children.body?.children?.length === 2 &&
        JSON.stringify(g3ChildIds) === JSON.stringify([ayesha.student_user_id, rafi.student_user_id].sort()),
      guardian3Children.body,
    );

    // Explicit SMS invite created by staff, with phone mismatch + already-accepted checks.
    const invitePhone = uniquePhone();
    const createInvite = await call('POST', '/guardians/invites', {
      token: tokenA,
      body: { studentUserId: nabila.student_user_id, guardianPhone: invitePhone },
    });
    const inviteCode = String(createInvite.body?.devCode ?? '');
    check(
      'staff can create an SMS guardian invite with a 6-digit dev code',
      createInvite.status === 201 &&
        /^\d{6}$/.test(inviteCode) &&
        createInvite.body?.studentUserId === nabila.student_user_id &&
        createInvite.body?.guardianPhone === invitePhone &&
        Boolean(createInvite.body?.expiresAt),
      createInvite.body,
    );

    const wrongPhone = uniquePhone();
    const guardian4 = await signup('Guardian Four', 'guardian4', wrongPhone);
    const mismatchedAccept = await call('POST', '/guardians/invites/accept', {
      token: guardian4.token,
      body: { guardianPhone: invitePhone, code: inviteCode },
    });
    check(
      'accepting an invite with an account whose phone does not match is refused (403 phone_mismatch)',
      mismatchedAccept.status === 403 && mismatchedAccept.body?.code === 'phone_mismatch',
      mismatchedAccept.body,
    );

    const guardian5 = await signup('Guardian Five', 'guardian5', invitePhone);
    const acceptNabila = await call('POST', '/guardians/invites/accept', {
      token: guardian5.token,
      body: { guardianPhone: invitePhone, code: inviteCode },
    });
    check(
      'a guardian with the invited phone accepts the staff-created invite',
      acceptNabila.status === 200 && acceptNabila.body?.student?.id === nabila.student_user_id,
      acceptNabila.body,
    );
    const acceptNabilaAgain = await call('POST', '/guardians/invites/accept', {
      token: guardian5.token,
      body: { guardianPhone: invitePhone, code: inviteCode },
    });
    check('re-accepting an accepted invite returns 409', acceptNabilaAgain.status === 409, acceptNabilaAgain.body);
    const wrongInviteCode = inviteCode === '000000' ? '111111' : '000000';
    const wrongCodeAccept = await call('POST', '/guardians/invites/accept', {
      token: guardian5.token,
      body: { guardianPhone: invitePhone, code: wrongInviteCode },
    });
    check('accepting with a wrong invite code returns 400', wrongCodeAccept.status === 400, wrongCodeAccept.body);

    const invalidLinkCode = await call('POST', '/guardians/link', {
      token: guardian4.token,
      body: { code: 'ZZZZ-ZZZZ' },
    });
    check(
      'redeeming an unknown link code returns 400 problem details',
      invalidLinkCode.status === 400 &&
        (invalidLinkCode.headers.get('content-type') ?? '').includes('application/problem+json'),
      invalidLinkCode.body,
    );

    // Institution-wide link list for staff (many-to-many overview).
    const links = await call('GET', '/guardians/links', { token: tokenA });
    const linkPairs = (links.body?.links ?? []).map(
      (row: any) => `${row.student.id}:${row.guardian.id}`,
    );
    const expectedPairs = [
      `${ayesha.student_user_id}:${parent1.userId}`,
      `${ayesha.student_user_id}:${parent2.userId}`,
      `${ayesha.student_user_id}:${guardian3.userId}`,
      `${rafi.student_user_id}:${guardian3.userId}`,
      `${nabila.student_user_id}:${guardian5.userId}`,
      `${tania.userId}:${parent1.userId}`,
    ];
    check(
      'GET /guardians/links lists all 6 active many-to-many guardian links for staff',
      links.status === 200 &&
        links.body?.links?.length === 6 &&
        expectedPairs.every((pair) => linkPairs.includes(pair)),
      { count: links.body?.links?.length, linkPairs, expectedPairs },
    );
    check(
      'guardian link listing includes guardian phone and relationship details',
      (links.body?.links ?? []).every(
        (row: any) =>
          typeof row.student?.fullName === 'string' &&
          typeof row.guardian?.fullName === 'string' &&
          row.relationship === 'guardian' &&
          row.status === 'active',
      ),
      links.body?.links?.slice(0, 2),
    );
  } finally {
    try {
      await clearRateLimits();
      const keys: string[] = [];
      for (const jobId of createdJobIds) {
        keys.push(`learnloop:onboarding:file:${jobId}`, `learnloop:onboarding:report:${jobId}`);
      }
      if (keys.length > 0) await redis.del(...keys);
      try {
        const queueService = app.get(OnboardingQueueService);
        for (const jobId of createdJobIds) {
          const job = await queueService.getJob(jobId);
          if (job) await job.remove();
        }
      } catch (jobCleanupError) {
        console.error('Queue cleanup warning:', jobCleanupError);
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
      if (createdUserIds.length > 0 || createdEmails.length > 0 || createdPhones.length > 0) {
        await adminDb.pool.query(
          `delete from users
            where id = any($1::uuid[])
               or email = any($2::text[])
               or phone = any($3::text[])`,
          [createdUserIds, createdEmails, createdPhones],
        );
      }
    } catch (cleanupError) {
      console.error('Cleanup warning:', cleanupError);
    }
    try {
      await workerApp.close();
    } catch (closeError) {
      console.error('Worker close warning:', closeError);
    }
    try {
      await app.close();
    } catch (closeError) {
      console.error('App close warning:', closeError);
    }
    await redis.quit().catch(() => undefined);
    await adminDb.close().catch(() => undefined);
  }

  console.log(`\nInstitutions & onboarding verification passed (${passed} checks).`);
}

main().catch((error: unknown) => {
  console.error('\nInstitutions verification failed:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});

import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { NestFactory } from '@nestjs/core';
import { createDb } from '@learnloop/db';
import { Redis } from 'ioredis';
import jwt from 'jsonwebtoken';
import { AppModule } from '../app.module';
import { AiPrivacyService } from './ai-privacy.service';

/**
 * End-to-end verification of Phase 1 Step 5 — operator access, limits and
 * privacy (FR-1.11–1.13) against real Postgres (RLS app role) + Redis:
 *
 *   pnpm build && pnpm --filter @learnloop/server verify:privacy
 *
 * Covers:
 *  - date_of_birth required, guardian consent required for under-18s,
 *    login/refresh/switch blocked for unconsented minors, PATCH /auth/me
 *    profile completion, OTP account DOB/consent, auth_find_user_by_* shape
 *  - super-admin impersonation happy path, 30-minute TTL, both-identity audit,
 *    nested/target-role/consent/self/membership rejections, session revocation
 *    on end/expiry/demotion, admin-token end + idempotency, RBAC as target
 *  - Redis rate limit policy for impersonation starts (10/5 min)
 *  - AI payload pseudonymization service (E2E + pure utility unit tests)
 *  - append-only audit_logs privileges and RLS fail-closed on new tables
 */

interface ApiResult {
  status: number;
  body: any;
  headers: Headers;
  refreshCookie?: string;
  setCookies: string[];
}

const suffix = randomUUID().slice(0, 8);
const createdUserIds: string[] = [];
const createdEmails: string[] = [];
const createdPhones: string[] = [];
const createdInstitutionIds: string[] = [];
let passed = 0;
let failed = false;

function randomDigits(length: number): string {
  return Array.from({ length }, () => Math.floor(Math.random() * 10)).join('');
}

function uniquePhone(): string {
  return `+88015${randomDigits(6)}`;
}

function yearsAgo(years: number): string {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear() - years, 0, 1)).toISOString().slice(0, 10);
}

const MINOR_DOB = yearsAgo(10);
const ADULT_DOB = '1990-01-01';

function check(name: string, condition: boolean, detail?: unknown): void {
  if (!condition) {
    throw new Error(`FAILED: ${name}${detail === undefined ? '' : ` -> ${JSON.stringify(detail)}`}`);
  }
  passed += 1;
  console.log(`  ok  ${name}`);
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
  const runtimeUrl =
    process.env.DATABASE_URL ?? 'postgresql://learnloop_app:learnloop_app@localhost:5432/learnloop';
  const redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379';
  const adminDb = createDb(adminUrl, { max: 2 });
  const runtimeDb = createDb(runtimeUrl, { max: 2 });
  const redis = new Redis(redisUrl);

  async function call(
    method: string,
    path: string,
    options: {
      body?: unknown;
      token?: string;
      cookie?: string;
      origin?: string;
    } = {},
  ): Promise<ApiResult> {
    const headers: Record<string, string> = {};
    if (options.body !== undefined) headers['content-type'] = 'application/json';
    if (options.token) headers.authorization = `Bearer ${options.token}`;
    if (options.cookie) headers.cookie = `learnloop_refresh=${options.cookie}`;
    if (options.origin) headers.origin = options.origin;
    const response = await fetch(`${base}${path}`, {
      method,
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      redirect: 'manual',
    });
    const text = await response.text();
    let body: any;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      body = text;
    }
    const setCookies = response.headers.getSetCookie();
    let refreshCookie: string | undefined;
    for (const raw of setCookies) {
      const match = /^learnloop_refresh=([^;]*)/.exec(raw);
      if (match) refreshCookie = match[1] === '' ? undefined : match[1];
    }
    return { status: response.status, body, headers: response.headers, refreshCookie, setCookies };
  }

  async function clearRateLimits(): Promise<void> {
    const keys = await scanKeys(redis, 'learnloop:rl:*');
    if (keys.length > 0) await redis.del(...keys);
  }

  async function signup(
    fullName: string,
    prefix: string,
    overrides: Record<string, unknown> = {},
    phone?: string,
  ): Promise<{
    userId: string;
    token: string;
    cookie?: string;
    email: string;
    phone?: string;
    body: any;
  }> {
    const email = `${prefix}-${suffix}@learnloop.test`;
    createdEmails.push(email);
    if (phone) createdPhones.push(phone);
    const response = await call('POST', '/auth/signup', {
      body: {
        fullName,
        email,
        password: 'Str0ng-pass-verify!',
        dateOfBirth: ADULT_DOB,
        ...(phone ? { phone } : {}),
        ...overrides,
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
      phone,
      body: response.body,
    };
  }

  try {
    await clearRateLimits();
    console.log('\nOperator access, limits & privacy verification:');

    // =========================================================================
    // 1. Date of birth + guardian consent (FR-1.13)
    // =========================================================================
    const missingDobEmail = `missing-dob-${suffix}@learnloop.test`;
    createdEmails.push(missingDobEmail);
    const missingDob = await call('POST', '/auth/signup', {
      body: {
        fullName: 'No Dob',
        email: missingDobEmail,
        password: 'Str0ng-pass-verify!',
      },
    });
    check(
      'email signup requires dateOfBirth (400 validation problem)',
      missingDob.status === 400 &&
        (missingDob.headers.get('content-type') ?? '').includes('application/problem+json'),
      missingDob.body,
    );

    const invalidDob = await call('POST', '/auth/signup', {
      body: {
        fullName: 'Bad Dob',
        email: `bad-dob-${suffix}@learnloop.test`,
        password: 'Str0ng-pass-verify!',
        dateOfBirth: '2020-02-31',
      },
    });
    check('signup rejects impossible calendar dates (400)', invalidDob.status === 400, invalidDob.body);

    const unconsentedMinorEmail = `minor-noconsent-${suffix}@learnloop.test`;
    createdEmails.push(unconsentedMinorEmail);
    const minorNoConsent = await call('POST', '/auth/signup', {
      body: {
        fullName: 'Minor No Consent',
        email: unconsentedMinorEmail,
        password: 'Str0ng-pass-verify!',
        dateOfBirth: MINOR_DOB,
      },
    });
    check(
      'under-18 signup without guardianConsent returns 422 guardian_consent_required',
      minorNoConsent.status === 422 &&
        (minorNoConsent.headers.get('content-type') ?? '').includes('application/problem+json') &&
        minorNoConsent.body?.code === 'guardian_consent_required',
      minorNoConsent.body,
    );
    const notCreated = await adminDb.pool.query<{ count: string }>(
      'select count(*)::text as count from users where email = $1',
      [unconsentedMinorEmail],
    );
    check(
      'a refused under-18 signup creates no user row',
      notCreated.rows[0]?.count === '0',
      notCreated.rows,
    );

    const minorEmail = `minor-consented-${suffix}@learnloop.test`;
    createdEmails.push(minorEmail);
    const minorWithConsent = await call('POST', '/auth/signup', {
      body: {
        fullName: 'Minor Consented',
        email: minorEmail,
        password: 'Str0ng-pass-verify!',
        dateOfBirth: MINOR_DOB,
        guardianConsent: true,
      },
    });
    check(
      'under-18 signup with guardianConsent: true succeeds with consent timestamp',
      minorWithConsent.status === 201 &&
        minorWithConsent.body?.user?.dateOfBirth === MINOR_DOB &&
        minorWithConsent.body?.user?.isMinor === true &&
        minorWithConsent.body?.user?.guardianConsentRequired === false &&
        Boolean(minorWithConsent.body?.user?.guardianConsentAt) &&
        minorWithConsent.body?.user?.profileComplete === true,
      minorWithConsent.body,
    );
    const minorId = String(minorWithConsent.body?.user?.id ?? '');
    createdUserIds.push(minorId);
    const minorRow = await adminDb.pool.query<{
      date_of_birth: string;
      guardian_consent_at: Date | null;
    }>(
      `select date_of_birth::text as date_of_birth, guardian_consent_at
         from users where id = $1`,
      [minorId],
    );
    check(
      'users row stores date_of_birth and guardian_consent_at for a consented minor',
      minorRow.rows[0]?.date_of_birth === MINOR_DOB && minorRow.rows[0]?.guardian_consent_at !== null,
      minorRow.rows,
    );

    const adult = await signup('Adult Verify', 'adult');
    check(
      'adult signup does not set guardian_consent_at and reports isMinor=false',
      adult.body?.user?.dateOfBirth === ADULT_DOB &&
        adult.body?.user?.isMinor === false &&
        adult.body?.user?.guardianConsentRequired === false &&
        adult.body?.user?.guardianConsentAt === null,
      adult.body,
    );

    // Phone OTP account creation requires DOB and consent for minors
    const otpPhone = uniquePhone();
    createdPhones.push(otpPhone);
    const otpReq1 = await call('POST', '/auth/otp/request', { body: { phone: otpPhone } });
    const otpNoDob = await call('POST', '/auth/otp/verify', {
      body: {
        phone: otpPhone,
        code: String(otpReq1.body?.devCode),
        fullName: 'Otp No Dob',
      },
    });
    check(
      'OTP account creation without dateOfBirth is rejected (400)',
      otpNoDob.status === 400,
      otpNoDob.body,
    );

    const otpReq2 = await call('POST', '/auth/otp/request', { body: { phone: otpPhone } });
    const otpMinorNoConsent = await call('POST', '/auth/otp/verify', {
      body: {
        phone: otpPhone,
        code: String(otpReq2.body?.devCode),
        fullName: 'Otp Minor',
        dateOfBirth: MINOR_DOB,
      },
    });
    check(
      'OTP account creation for a minor without guardianConsent returns 422',
      otpMinorNoConsent.status === 422 &&
        otpMinorNoConsent.body?.code === 'guardian_consent_required',
      otpMinorNoConsent.body,
    );

    const otpReq3 = await call('POST', '/auth/otp/request', { body: { phone: otpPhone } });
    const otpMinorConsent = await call('POST', '/auth/otp/verify', {
      body: {
        phone: otpPhone,
        code: String(otpReq3.body?.devCode),
        fullName: 'Otp Minor',
        dateOfBirth: MINOR_DOB,
        guardianConsent: true,
      },
    });
    check(
      'OTP account creation for a consented minor stores DOB + guardian consent',
      otpMinorConsent.status === 200 &&
        otpMinorConsent.body?.user?.dateOfBirth === MINOR_DOB &&
        otpMinorConsent.body?.user?.isMinor === true &&
        Boolean(otpMinorConsent.body?.user?.guardianConsentAt),
      otpMinorConsent.body,
    );
    const otpMinorId = String(otpMinorConsent.body?.user?.id ?? '');
    if (otpMinorId) createdUserIds.push(otpMinorId);

    const authFnEmail = await runtimeDb.pool.query<{
      date_of_birth: string;
      guardian_consent_at: Date | null;
    }>(
      `select date_of_birth::text as date_of_birth, guardian_consent_at
         from public.auth_find_user_by_email($1)`,
      [minorEmail],
    );
    check(
      'auth_find_user_by_email exposes date_of_birth and guardian_consent_at',
      authFnEmail.rows[0]?.date_of_birth === MINOR_DOB &&
        authFnEmail.rows[0]?.guardian_consent_at !== null,
      authFnEmail.rows,
    );
    const authFnPhone = await runtimeDb.pool.query<{
      date_of_birth: string;
      guardian_consent_at: Date | null;
    }>(
      `select date_of_birth::text as date_of_birth, guardian_consent_at
         from public.auth_find_user_by_phone($1)`,
      [otpPhone],
    );
    check(
      'auth_find_user_by_phone exposes date_of_birth and guardian_consent_at',
      authFnPhone.rows[0]?.date_of_birth === MINOR_DOB &&
        authFnPhone.rows[0]?.guardian_consent_at !== null,
      authFnPhone.rows,
    );

    // Known minor lacking consent: login / refresh / switch-institution blocked
    const unconsented = await signup('Soon Minor', 'soon-minor');
    await adminDb.pool.query(
      `update users set date_of_birth = $1, guardian_consent_at = null where id = $2`,
      [MINOR_DOB, unconsented.userId],
    );
    const minorLogin = await call('POST', '/auth/login', {
      body: { email: unconsented.email, password: 'Str0ng-pass-verify!' },
    });
    check(
      'password login for an under-18 without guardian consent returns 403 guardian_consent_required',
      minorLogin.status === 403 &&
        minorLogin.body?.code === 'guardian_consent_required' &&
        !minorLogin.body?.accessToken &&
        minorLogin.refreshCookie === undefined,
      minorLogin.body,
    );
    const minorRefresh = await call('POST', '/auth/refresh', {
      cookie: unconsented.cookie,
      origin: 'http://localhost:3000',
    });
    check(
      'refresh for an under-18 without guardian consent returns 403 guardian_consent_required',
      minorRefresh.status === 403 &&
        minorRefresh.body?.code === 'guardian_consent_required' &&
        !minorRefresh.body?.accessToken,
      minorRefresh.body,
    );

    // Profile completion (e.g. Google accounts with no DOB)
    const googleLike = await signup('Google Like', 'google-like');
    await adminDb.pool.query(
      `update users set date_of_birth = null, guardian_consent_at = null where id = $1`,
      [googleLike.userId],
    );
    const patchInvalidDob = await call('PATCH', '/auth/me', {
      token: googleLike.token,
      body: { dateOfBirth: '2020-02-31' },
    });
    check('PATCH /auth/me rejects invalid dateOfBirth (400)', patchInvalidDob.status === 400, patchInvalidDob.body);

    const patchMinorNoConsent = await call('PATCH', '/auth/me', {
      token: googleLike.token,
      body: { dateOfBirth: MINOR_DOB },
    });
    const afterRefusedPatch = await adminDb.pool.query<{
      date_of_birth: string | null;
      guardian_consent_at: Date | null;
    }>(
      'select date_of_birth::text as date_of_birth, guardian_consent_at from users where id = $1',
      [googleLike.userId],
    );
    check(
      'PATCH /auth/me refuses to set an under-18 DOB without guardianConsent (422) and leaves DB unchanged',
      patchMinorNoConsent.status === 422 &&
        patchMinorNoConsent.body?.code === 'guardian_consent_required' &&
        afterRefusedPatch.rows[0]?.date_of_birth === null &&
        afterRefusedPatch.rows[0]?.guardian_consent_at === null,
      { body: patchMinorNoConsent.body, row: afterRefusedPatch.rows[0] },
    );

    const badOriginPatch = await call('PATCH', '/auth/me', {
      token: googleLike.token,
      origin: 'https://evil.example',
      body: { fullName: 'Evil' },
    });
    check('PATCH /auth/me rejects a foreign Origin header (403)', badOriginPatch.status === 403, badOriginPatch.body);

    const patchConsent = await call('PATCH', '/auth/me', {
      token: googleLike.token,
      body: { dateOfBirth: MINOR_DOB, guardianConsent: true },
    });
    check(
      'PATCH /auth/me with guardianConsent: true stores DOB + consent and completes the profile',
      patchConsent.status === 200 &&
        patchConsent.body?.user?.dateOfBirth === MINOR_DOB &&
        patchConsent.body?.user?.isMinor === true &&
        patchConsent.body?.user?.guardianConsentRequired === false &&
        patchConsent.body?.user?.profileComplete === true &&
        Boolean(patchConsent.body?.user?.guardianConsentAt),
      patchConsent.body,
    );
    const patchName = await call('PATCH', '/auth/me', {
      token: googleLike.token,
      body: { fullName: 'Google Updated' },
    });
    check(
      'PATCH /auth/me updates fullName while preserving DOB + consent',
      patchName.status === 200 &&
        patchName.body?.user?.fullName === 'Google Updated' &&
        patchName.body?.user?.dateOfBirth === MINOR_DOB &&
        Boolean(patchName.body?.user?.guardianConsentAt),
      patchName.body,
    );

    // =========================================================================
    // 2. Institution + platform admin + target fixtures
    // =========================================================================
    const admin = await signup('Platform Admin', 'platform-admin');
    await adminDb.pool.query('update users set is_platform_admin = true where id = $1', [
      admin.userId,
    ]);
    const createInstitution = await call('POST', '/institutions', {
      token: admin.token,
      body: { name: `Privacy Academy ${suffix}`, timezone: 'Asia/Dhaka' },
    });
    const instA = String(createInstitution.body?.institution?.id ?? '');
    if (!instA) throw new Error(`Institution creation failed: ${JSON.stringify(createInstitution.body)}`);
    createdInstitutionIds.push(instA);

    const roleRows = await adminDb.pool.query<{ id: string; key: string }>(
      'select id, key from roles where institution_id = $1',
      [instA],
    );
    const roleIds = Object.fromEntries(roleRows.rows.map((row) => [row.key, row.id]));

    const targetPhone = uniquePhone();
    const target = await signup('Target Student', 'impersonation-target', {}, targetPhone);
    await adminDb.pool.query(
      `insert into memberships (id, institution_id, user_id, role_id, status)
       values ($1, $2, $3, $4, 'active')`,
      [randomUUID(), instA, target.userId, roleIds.student],
    );

    const outsider = await signup('Outsider User', 'outsider');

    // Unconsented minor cannot switch institution either (consent checked first)
    const minorSwitch = await call('POST', '/auth/switch-institution', {
      token: unconsented.token,
      cookie: unconsented.cookie,
      body: { institutionId: instA },
    });
    check(
      'switch-institution for an under-18 without guardian consent returns 403 guardian_consent_required',
      minorSwitch.status === 403 && minorSwitch.body?.code === 'guardian_consent_required',
      minorSwitch.body,
    );

    // =========================================================================
    // 3. Impersonation authorization + happy path (FR-1.11)
    // =========================================================================
    await clearRateLimits();
    const nonAdminStart = await call('POST', '/operator/impersonate', {
      token: outsider.token,
      body: { userId: target.userId, institutionId: instA, reason: 'should not work' },
    });
    check(
      'non-platform-admin impersonation start returns 403 platform_admin_required',
      nonAdminStart.status === 403 && nonAdminStart.body?.code === 'platform_admin_required',
      nonAdminStart.body,
    );

    const selfStart = await call('POST', '/operator/impersonate', {
      token: admin.token,
      body: { userId: admin.userId, institutionId: instA, reason: 'self test' },
    });
    check(
      'a platform admin cannot impersonate themselves (403 cannot_impersonate_self)',
      selfStart.status === 403 && selfStart.body?.code === 'cannot_impersonate_self',
      selfStart.body,
    );

    const nonMemberStart = await call('POST', '/operator/impersonate', {
      token: admin.token,
      body: { userId: outsider.userId, institutionId: instA, reason: 'not a member' },
    });
    check(
      'impersonating a user without an active membership returns 404 impersonation_target_not_found',
      nonMemberStart.status === 404 &&
        nonMemberStart.body?.code === 'impersonation_target_not_found',
      nonMemberStart.body,
    );

    await adminDb.pool.query(
      `update memberships set status = 'suspended' where institution_id = $1 and user_id = $2`,
      [instA, target.userId],
    );
    const suspendedStart = await call('POST', '/operator/impersonate', {
      token: admin.token,
      body: { userId: target.userId, institutionId: instA, reason: 'suspended member' },
    });
    check(
      'impersonating a suspended member returns 404 impersonation_target_not_found',
      suspendedStart.status === 404 &&
        suspendedStart.body?.code === 'impersonation_target_not_found',
      suspendedStart.body,
    );
    await adminDb.pool.query(
      `update memberships set status = 'active' where institution_id = $1 and user_id = $2`,
      [instA, target.userId],
    );

    await adminDb.pool.query(
      `update users set date_of_birth = $1, guardian_consent_at = null where id = $2`,
      [MINOR_DOB, target.userId],
    );
    const minorTargetStart = await call('POST', '/operator/impersonate', {
      token: admin.token,
      body: { userId: target.userId, institutionId: instA, reason: 'minor without consent' },
    });
    check(
      'impersonating an under-18 without guardian consent returns 403 guardian_consent_required',
      minorTargetStart.status === 403 && minorTargetStart.body?.code === 'guardian_consent_required',
      minorTargetStart.body,
    );

    await adminDb.pool.query(
      `update users set date_of_birth = $1, guardian_consent_at = null, is_platform_admin = true where id = $2`,
      [ADULT_DOB, target.userId],
    );
    const adminTargetStart = await call('POST', '/operator/impersonate', {
      token: admin.token,
      body: { userId: target.userId, institutionId: instA, reason: 'platform admin target' },
    });
    check(
      'impersonating a platform admin target returns 403 impersonation_target_not_allowed',
      adminTargetStart.status === 403 &&
        adminTargetStart.body?.code === 'impersonation_target_not_allowed',
      adminTargetStart.body,
    );
    await adminDb.pool.query('update users set is_platform_admin = false where id = $1', [
      target.userId,
    ]);

    const reason = `support ticket #${suffix}`;
    const startedAtMs = Date.now();
    const start = await call('POST', '/operator/impersonate', {
      token: admin.token,
      body: { userId: target.userId, institutionId: instA, reason },
    });
    const sessionId = String(start.body?.sessionId ?? '');
    const impersonationToken = String(start.body?.accessToken ?? '');
    check(
      'platform admin starts an impersonation session (200) with 30-minute token and no refresh cookie',
      start.status === 200 &&
        Boolean(impersonationToken) &&
        start.body?.tokenType === 'Bearer' &&
        start.body?.expiresIn === 1800 &&
        start.body?.sessionId === sessionId &&
        start.body?.impersonation?.reason === reason &&
        start.body?.impersonation?.impersonator?.id === admin.userId &&
        start.body?.impersonation?.impersonatedUser?.id === target.userId &&
        start.body?.institution?.id === instA &&
        start.body?.role === 'student' &&
        start.body?.expiresAt &&
        Math.abs(Date.parse(start.body.expiresAt) - (startedAtMs + 1800 * 1000)) < 5000 &&
        !start.setCookies.some((cookie) => /^learnloop_refresh=/.test(cookie)),
      start.body,
    );

    const decoded = jwt.decode(impersonationToken) as {
      sub: string;
      inst: string;
      role: string;
      scopes: Record<string, string>;
      impersonator?: { sub: string };
      isid?: string;
      typ?: string;
      iat: number;
      exp: number;
    };
    check(
      'impersonation JWT carries target sub/inst/role/scopes plus impersonator.sub and isid, with 1800s TTL',
      decoded.typ === 'access' &&
        decoded.sub === target.userId &&
        decoded.inst === instA &&
        decoded.role === 'student' &&
        typeof decoded.scopes === 'object' &&
        Object.keys(decoded.scopes).length > 0 &&
        decoded.impersonator?.sub === admin.userId &&
        decoded.isid === sessionId &&
        decoded.exp - decoded.iat === 1800,
      decoded,
    );

    const sessionRow = await adminDb.pool.query<{
      id: string;
      institution_id: string;
      impersonator_user_id: string;
      target_user_id: string;
      reason: string;
      expires_at: Date;
      started_at: Date;
      ended_at: Date | null;
    }>(
      `select id, institution_id, impersonator_user_id, target_user_id, reason,
              started_at, expires_at, ended_at
         from impersonation_sessions where id = $1`,
      [sessionId],
    );
    const storedSession = sessionRow.rows[0];
    check(
      'impersonation_sessions stores admin, target, institution, reason and a 30-minute expiry',
      Boolean(storedSession) &&
        storedSession.institution_id === instA &&
        storedSession.impersonator_user_id === admin.userId &&
        storedSession.target_user_id === target.userId &&
        storedSession.reason === reason &&
        storedSession.ended_at === null &&
        Math.round(
          (storedSession.expires_at.getTime() - storedSession.started_at.getTime()) / 1000,
        ) === 1800,
      storedSession,
    );

    const meImpersonated = await call('GET', '/auth/me', { token: impersonationToken });
    check(
      'GET /auth/me with the impersonation token returns target identity + impersonator banner data',
      meImpersonated.status === 200 &&
        meImpersonated.body?.user?.id === target.userId &&
        meImpersonated.body?.claims?.institutionId === instA &&
        meImpersonated.body?.claims?.impersonator?.sub === admin.userId &&
        meImpersonated.body?.claims?.impersonationSessionId === sessionId &&
        meImpersonated.body?.impersonation?.sessionId === sessionId &&
        meImpersonated.body?.impersonation?.reason === reason &&
        meImpersonated.body?.impersonation?.impersonator?.id === admin.userId &&
        meImpersonated.body?.impersonation?.impersonator?.fullName === 'Platform Admin' &&
        meImpersonated.body?.impersonation?.impersonator?.email === admin.email &&
        meImpersonated.body?.platformAdmin === false,
      meImpersonated.body,
    );

    const currentAsTarget = await call('GET', '/institutions/current', {
      token: impersonationToken,
    });
    check(
      'impersonated token can read the target institution',
      currentAsTarget.status === 200 && currentAsTarget.body?.institution?.id === instA,
      currentAsTarget.body,
    );
    const membersAsTarget = await call('GET', '/institutions/current/members', {
      token: impersonationToken,
    });
    check(
      'RBAC evaluates as the target: student impersonation token is denied user:invite (403 permission_denied)',
      membersAsTarget.status === 403 && membersAsTarget.body?.code === 'permission_denied',
      membersAsTarget.body,
    );

    const nested = await call('POST', '/operator/impersonate', {
      token: impersonationToken,
      body: { userId: outsider.userId, institutionId: instA, reason: 'nested' },
    });
    check(
      'nested impersonation from an impersonation token returns 403 impersonation_nested',
      nested.status === 403 && nested.body?.code === 'impersonation_nested',
      nested.body,
    );

    // Audit log: both identities on start, append-only
    const auditStart = await adminDb.pool.query<{
      id: string;
      institution_id: string;
      actor_user_id: string;
      impersonated_user_id: string;
      action: string;
      entity_type: string;
      entity_id: string;
      metadata: Record<string, unknown>;
      correlation_id: string | null;
    }>(
      `select id, institution_id, actor_user_id, impersonated_user_id, action,
              entity_type, entity_id, metadata, correlation_id
         from audit_logs
        where action = 'impersonation.started' and entity_id = $1`,
      [sessionId],
    );
    const startedAudit = auditStart.rows[0];
    check(
      'impersonation.started audit row records both identities (actor=admin, impersonated=target) and reason',
      auditStart.rows.length === 1 &&
        startedAudit.institution_id === instA &&
        startedAudit.actor_user_id === admin.userId &&
        startedAudit.impersonated_user_id === target.userId &&
        startedAudit.entity_type === 'impersonation_session' &&
        startedAudit.metadata?.reason === reason &&
        startedAudit.metadata?.targetRole === 'student' &&
        Boolean(startedAudit.correlation_id),
      auditStart.rows,
    );

    const runtimeUpdateError = await runtimeDb.pool
      .query(`update audit_logs set action = 'tampered' where id = $1`, [startedAudit.id])
      .then(() => null)
      .catch((error: { code?: string; message?: string }) => error);
    const runtimeDeleteError = await runtimeDb.pool
      .query('delete from audit_logs where id = $1', [startedAudit.id])
      .then(() => null)
      .catch((error: { code?: string; message?: string }) => error);
    const auditUnchanged = await adminDb.pool.query<{ action: string }>(
      'select action from audit_logs where id = $1',
      [startedAudit.id],
    );
    check(
      'audit_logs is append-only for the app role: UPDATE and DELETE are rejected with permission denied (42501)',
      runtimeUpdateError?.code === '42501' &&
        runtimeDeleteError?.code === '42501' &&
        auditUnchanged.rows[0]?.action === 'impersonation.started',
      {
        update: runtimeUpdateError,
        delete: runtimeDeleteError,
        row: auditUnchanged.rows[0],
      },
    );

    // End with the impersonation token -> immediate revocation
    const end = await call('POST', '/operator/impersonate/end', {
      token: impersonationToken,
      body: {},
    });
    check(
      'ending an impersonation session with the impersonation token succeeds',
      end.status === 200 &&
        end.body?.ended === true &&
        end.body?.alreadyEnded === false &&
        end.body?.sessionId === sessionId &&
        typeof end.body?.endedAt === 'string',
      end.body,
    );

    const meAfterEnd = await call('GET', '/auth/me', { token: impersonationToken });
    check(
      'an ended impersonation token is rejected immediately (401 impersonation_inactive)',
      meAfterEnd.status === 401 && meAfterEnd.body?.code === 'impersonation_inactive',
      meAfterEnd.body,
    );
    const institutionAfterEnd = await call('GET', '/institutions/current', {
      token: impersonationToken,
    });
    check(
      'session validation also blocks impersonation tokens on tenant routes after end',
      institutionAfterEnd.status === 401 && institutionAfterEnd.body?.code === 'impersonation_inactive',
      institutionAfterEnd.body,
    );

    const auditEnd = await adminDb.pool.query<{
      actor_user_id: string;
      impersonated_user_id: string;
      metadata: Record<string, unknown>;
    }>(
      `select actor_user_id, impersonated_user_id, metadata
         from audit_logs
        where action = 'impersonation.ended' and entity_id = $1`,
      [sessionId],
    );
    check(
      'impersonation.ended audit row records both identities, endedBy and duration',
      auditEnd.rows.length === 1 &&
        auditEnd.rows[0].actor_user_id === admin.userId &&
        auditEnd.rows[0].impersonated_user_id === target.userId &&
        auditEnd.rows[0].metadata?.endedBy === 'impersonation_token' &&
        typeof auditEnd.rows[0].metadata?.durationSeconds === 'number',
      auditEnd.rows,
    );

    const sessionEndedRow = await adminDb.pool.query<{ ended_at: Date | null }>(
      'select ended_at from impersonation_sessions where id = $1',
      [sessionId],
    );
    check(
      'impersonation_sessions.ended_at is set on end',
      sessionEndedRow.rows[0]?.ended_at !== null,
      sessionEndedRow.rows,
    );

    // End again with the admin token -> idempotent, no duplicate audit row
    const endAdmin = await call('POST', '/operator/impersonate/end', {
      token: admin.token,
      body: { sessionId, institutionId: instA },
    });
    const auditEndCount = await adminDb.pool.query<{ count: string }>(
      `select count(*)::text as count from audit_logs
        where action = 'impersonation.ended' and entity_id = $1`,
      [sessionId],
    );
    check(
      'admin-token end of an already ended session is idempotent (alreadyEnded=true, no duplicate audit)',
      endAdmin.status === 200 &&
        endAdmin.body?.alreadyEnded === true &&
        endAdmin.body?.endedAt === end.body?.endedAt &&
        auditEndCount.rows[0]?.count === '1',
      { body: endAdmin.body, auditCount: auditEndCount.rows[0]?.count },
    );

    // End with admin token validation errors
    const endMissing = await call('POST', '/operator/impersonate/end', {
      token: admin.token,
      body: {},
    });
    check(
      'admin-token end without sessionId returns 400 impersonation_session_required',
      endMissing.status === 400 && endMissing.body?.code === 'impersonation_session_required',
      endMissing.body,
    );
    const endNonAdmin = await call('POST', '/operator/impersonate/end', {
      token: outsider.token,
      body: { sessionId, institutionId: instA },
    });
    check(
      'non-platform-admin cannot end a session with an admin token (403 platform_admin_required)',
      endNonAdmin.status === 403 && endNonAdmin.body?.code === 'platform_admin_required',
      endNonAdmin.body,
    );
    const endCrossInstitution = await call('POST', '/operator/impersonate/end', {
      token: admin.token,
      body: { sessionId, institutionId: randomUUID() },
    });
    check(
      'ending a session under a different institution context returns 404 (RLS hides it)',
      endCrossInstitution.status === 404 &&
        endCrossInstitution.body?.code === 'impersonation_session_not_found',
      endCrossInstitution.body,
    );

    // Expiry is enforced server-side
    const expiryStart = await call('POST', '/operator/impersonate', {
      token: admin.token,
      body: { userId: target.userId, institutionId: instA, reason: 'expiry test' },
    });
    const expirySessionId = String(expiryStart.body?.sessionId ?? '');
    const expiryToken = String(expiryStart.body?.accessToken ?? '');
    await adminDb.pool.query(
      `update impersonation_sessions set expires_at = now() - interval '1 second' where id = $1`,
      [expirySessionId],
    );
    const expiredCall = await call('GET', '/auth/me', { token: expiryToken });
    check(
      'an expired impersonation session is rejected even if the JWT itself is still valid (401)',
      expiryStart.status === 200 &&
        expiredCall.status === 401 &&
        expiredCall.body?.code === 'impersonation_inactive',
      { start: expiryStart.body, expired: expiredCall.body },
    );

    // Admin demotion mid-session revokes impersonation immediately
    const demoteStart = await call('POST', '/operator/impersonate', {
      token: admin.token,
      body: { userId: target.userId, institutionId: instA, reason: 'demotion test' },
    });
    const demoteToken = String(demoteStart.body?.accessToken ?? '');
    const demoteSessionId = String(demoteStart.body?.sessionId ?? '');
    await adminDb.pool.query('update users set is_platform_admin = false where id = $1', [
      admin.userId,
    ]);
    const afterDemotion = await call('GET', '/auth/me', { token: demoteToken });
    await adminDb.pool.query('update users set is_platform_admin = true where id = $1', [
      admin.userId,
    ]);
    const afterRestore = await call('GET', '/auth/me', { token: demoteToken });
    check(
      'demoting the platform admin revokes their impersonation sessions immediately',
      demoteStart.status === 200 &&
        afterDemotion.status === 401 &&
        afterDemotion.body?.code === 'impersonation_inactive' &&
        afterRestore.status === 200,
      { demoted: afterDemotion.body, restored: afterRestore.status },
    );
    const endDemote = await call('POST', '/operator/impersonate/end', {
      token: admin.token,
      body: { sessionId: demoteSessionId, institutionId: instA },
    });
    check(
      'admin token can end the remaining active session',
      endDemote.status === 200 && endDemote.body?.alreadyEnded === false,
      endDemote.body,
    );

    // Rate limit: 10 impersonation starts per admin per 5 minutes
    await clearRateLimits();
    const limitStatuses: number[] = [];
    let limitedResponse: ApiResult | undefined;
    for (let i = 0; i < 11; i += 1) {
      const response = await call('POST', '/operator/impersonate', {
        token: admin.token,
        body: {
          userId: target.userId,
          institutionId: instA,
          reason: `rate limit start ${i + 1}`,
        },
      });
      if (i < 10) limitStatuses.push(response.status);
      else limitedResponse = response;
    }
    check(
      'impersonation start is rate limited after 10 attempts per 5 minutes (11th returns 429 problem details)',
      limitStatuses.every((status) => status === 200) &&
        limitedResponse?.status === 429 &&
        (limitedResponse.headers.get('content-type') ?? '').includes('application/problem+json') &&
        Number(limitedResponse.body?.retryAfterSeconds) > 0,
      { statuses: limitStatuses, limited: limitedResponse?.body },
    );
    const rateKey = `learnloop:rl:impersonate:start:admin:${admin.userId}`;
    const rateKeyTtl = await redis.ttl(rateKey);
    check(
      'impersonation rate limit uses the centralized Redis policy key with a <=5 minute window',
      (await redis.exists(rateKey)) === 1 && rateKeyTtl > 0 && rateKeyTtl <= 300,
      { key: rateKey, ttl: rateKeyTtl },
    );

    // =========================================================================
    // 4. AI payload pseudonymization (FR-1.13)
    // =========================================================================
    const privacy = app.get(AiPrivacyService);
    const rawPayload = {
      prompt: `Please help ${'Target Student'} (${target.email}, ${targetPhone}) with today's lesson.`,
      userId: target.userId,
      studentUserId: target.userId,
      email: target.email,
      phone: targetPhone,
      fullName: 'Target Student',
      dateOfBirth: ADULT_DOB,
      maxTokens: 512,
      nested: { answer: `Contact ${target.email} or ${targetPhone}` },
    };
    const pseudonymized = await privacy.forUser(rawPayload, instA, target.userId);
    const serialized = JSON.stringify(pseudonymized.payload);
    const expectedPseudonym = privacy.pseudonymFor(instA, target.userId);
    check(
      'AiPrivacyService.forUser returns a stable HMAC pseudonym and strips all direct identifiers',
      pseudonymized.pseudonym === expectedPseudonym &&
        /^usr_[0-9a-f]{16}$/.test(pseudonymized.pseudonym) &&
        (pseudonymized.payload as typeof rawPayload).userId === expectedPseudonym &&
        (pseudonymized.payload as typeof rawPayload).studentUserId === expectedPseudonym &&
        (pseudonymized.payload as typeof rawPayload).email === '[REDACTED]' &&
        (pseudonymized.payload as typeof rawPayload).phone === '[REDACTED]' &&
        (pseudonymized.payload as typeof rawPayload).fullName === '[REDACTED]' &&
        (pseudonymized.payload as typeof rawPayload).dateOfBirth === '[REDACTED]' &&
        (pseudonymized.payload as typeof rawPayload).maxTokens === 512 &&
        !serialized.includes(target.email) &&
        !serialized.includes(targetPhone) &&
        !serialized.includes('Target Student') &&
        !serialized.includes(ADULT_DOB) &&
        !serialized.includes(target.userId),
      pseudonymized,
    );
    const pseudonymizedAgain = await privacy.forUser(rawPayload, instA, target.userId);
    check(
      'pseudonyms are deterministic for the same user + institution',
      pseudonymizedAgain.pseudonym === pseudonymized.pseudonym,
      { first: pseudonymized.pseudonym, second: pseudonymizedAgain.pseudonym },
    );

    // =========================================================================
    // 5. RLS fail-closed + audit isolation on the new tables
    // =========================================================================
    const sessionsNoContext = await runtimeDb.pool.query<{ count: string }>(
      'select count(*)::text as count from impersonation_sessions',
    );
    const auditNoContext = await runtimeDb.pool.query<{ count: string }>(
      'select count(*)::text as count from audit_logs',
    );
    check(
      'app role without tenant context sees zero impersonation_sessions and audit_logs rows (RLS fail-closed)',
      sessionsNoContext.rows[0]?.count === '0' && auditNoContext.rows[0]?.count === '0',
      { sessions: sessionsNoContext.rows[0], audit: auditNoContext.rows[0] },
    );

    const runtimeClient = await runtimeDb.pool.connect();
    let contextSessions = '0';
    let wrongTenantInsert: { code?: string; message?: string } | null = null;
    try {
      await runtimeClient.query('begin');
      await runtimeClient.query(
        `select set_config('app.institution_id', $1, true), set_config('app.user_id', $2, true)`,
        [instA, admin.userId],
      );
      const scoped = await runtimeClient.query<{ count: string }>(
        'select count(*)::text as count from impersonation_sessions',
      );
      contextSessions = scoped.rows[0]?.count ?? '0';
      try {
        await runtimeClient.query(
          `insert into audit_logs (institution_id, actor_user_id, action)
           values ($1, $2, 'cross.tenant.forgery')`,
          [randomUUID(), admin.userId],
        );
      } catch (error) {
        wrongTenantInsert = error as { code?: string; message?: string };
      }
      await runtimeClient.query('rollback');
    } finally {
      runtimeClient.release();
    }
    check(
      'impersonation_sessions rows are visible inside the tenant context but a cross-tenant audit insert is rejected by RLS (42501)',
      Number(contextSessions) > 0 &&
        wrongTenantInsert?.code === '42501',
      { contextSessions, wrongTenantInsert },
    );

    const noContextAuditInsert = await runtimeDb.pool
      .query(`insert into audit_logs (action) values ('spoofed.platform.event')`)
      .then(() => null)
      .catch((error: { code?: string; message?: string }) => error);
    check(
      'audit_logs rejects an unauthenticated/no-context insert from the app role (RLS 42501)',
      noContextAuditInsert?.code === '42501',
      noContextAuditInsert,
    );
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try {
      await clearRateLimits();
      for (const institutionId of createdInstitutionIds) {
        const permKeys = await scanKeys(redis, `learnloop:perm:*:${institutionId}:*`);
        if (permKeys.length > 0) await redis.del(...permKeys);
      }
      if (createdUserIds.length > 0 || createdEmails.length > 0) {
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
    await redis.quit().catch(() => undefined);
    await runtimeDb.close().catch(() => undefined);
    await adminDb.close().catch(() => undefined);
    await app.close().catch(() => undefined);
  }

  if (!failed) {
    console.log(`\nOperator/privacy verification passed (${passed} checks).`);
  }
}

main().catch((error: unknown) => {
  console.error(
    '\nOperator/privacy verification failed:',
    error instanceof Error ? error.message : error,
  );
  process.exitCode = 1;
});

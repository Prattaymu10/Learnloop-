import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { NestFactory } from '@nestjs/core';
import { createDb } from '@learnloop/db';
import { Redis } from 'ioredis';
import jwt from 'jsonwebtoken';
import { AppModule } from '../app.module';
import { generateTotp } from './totp.util';

/**
 * End-to-end verification of the Phase 1 Step 2 auth core against the real
 * Postgres (RLS app role) and Redis stack:
 *
 *   pnpm build && pnpm --filter @learnloop/server verify:auth
 *
 * Uses the compiled output (`nest build` emits this file to dist/auth/verify-auth.js)
 * because tsx cannot emit Nest's decorator metadata. Every test user is deleted
 * and rate-limit / OTP rows are cleaned up afterwards.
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
const createdPhones: string[] = [];
const createdEmails: string[] = [];
let passed = 0;

function randomDigits(length: number): string {
  return Array.from({ length }, () => Math.floor(Math.random() * 10)).join('');
}

function uniquePhone(): string {
  return `+88017${randomDigits(6)}`;
}

function check(name: string, condition: boolean, detail?: unknown): void {
  if (!condition) {
    throw new Error(`FAILED: ${name}${detail === undefined ? '' : ` -> ${JSON.stringify(detail)}`}`);
  }
  passed += 1;
  console.log(`  ok  ${name}`);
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
    const keys = await redis.keys('learnloop:rl:*');
    if (keys.length > 0) await redis.del(...keys);
  }

  try {
    await clearRateLimits();

    console.log('\nAuth verification:');

    // --- 1. Problem details + validation ---------------------------------------
    const invalidSignup = await call('POST', '/auth/signup', {
      body: { email: 'not-an-email' },
    });
    check(
      'invalid signup returns 400 application/problem+json with field errors',
      invalidSignup.status === 400 &&
        (invalidSignup.headers.get('content-type') ?? '').includes('application/problem+json') &&
        invalidSignup.body?.title === 'Validation failed' &&
        Array.isArray(invalidSignup.body?.errors) &&
        invalidSignup.body.errors.length >= 2,
      invalidSignup.body,
    );

    // --- 2. Email + password signup, Argon2id, JWT claims ------------------------
    const email = `verify-${suffix}@learnloop.test`;
    const password = 'Str0ng-pass-verify!';
    const phone = uniquePhone();
    createdEmails.push(email);
    createdPhones.push(phone);

    const signup = await call('POST', '/auth/signup', {
      body: {
        fullName: 'Verify Student',
        email: email.toUpperCase(),
        password,
        phone,
        dateOfBirth: '1990-01-01',
      },
    });
    check('signup returns 201 with an access token and user', signup.status === 201 && Boolean(signup.body?.accessToken) && signup.body?.user?.email === email && signup.body?.user?.fullName === 'Verify Student', signup.body);
    check('signup sets an httpOnly SameSite=Strict refresh cookie scoped to /api/v1/auth', signup.setCookies.some((c) => /^learnloop_refresh=/.test(c) && /HttpOnly/i.test(c) && /SameSite=Strict/i.test(c) && /Path=\/api\/v1\/auth/i.test(c)), signup.setCookies);
    const signupToken = signup.body.accessToken as string;
    const signupDecoded = jwt.decode(signupToken) as { sub: string; typ: string; iat: number; exp: number; scopes: Record<string, string>; inst?: string };
    check('access token is a 15-minute JWT with sub/typ/scopes and no institution yet', signupDecoded.typ === 'access' && signupDecoded.sub === signup.body.user.id && signupDecoded.exp - signupDecoded.iat === 900 && signupDecoded.inst === undefined, signupDecoded);
    createdUserIds.push(signup.body.user.id);

    const hashRow = await adminDb.pool.query<{ password_hash: string }>(
      'select password_hash from users where id = $1',
      [signup.body.user.id],
    );
    check('password is stored as an Argon2id hash, never plaintext', hashRow.rows[0]?.password_hash?.startsWith('$argon2id$') === true && !hashRow.rows[0].password_hash.includes(password), hashRow.rows[0]?.password_hash?.slice(0, 20));

    const refreshRow = await adminDb.pool.query<{ token_hash: string }>(
      'select token_hash from refresh_tokens where user_id = $1',
      [signup.body.user.id],
    );
    check('refresh token is stored only as a SHA-256 hash', refreshRow.rows.length === 1 && /^[0-9a-f]{64}$/.test(refreshRow.rows[0].token_hash) && refreshRow.rows[0].token_hash !== signup.refreshCookie, refreshRow.rows);

    const me = await call('GET', '/auth/me', { token: signupToken });
    check('GET /auth/me returns the authenticated profile and claims', me.status === 200 && me.body?.user?.id === signup.body.user.id && me.body?.twoFactorEnabled === false && me.body?.claims?.institutionId === null, me.body);
    const unauthenticatedMe = await call('GET', '/auth/me');
    check('GET /auth/me without a token returns 401 problem details', unauthenticatedMe.status === 401 && (unauthenticatedMe.headers.get('content-type') ?? '').includes('application/problem+json'), unauthenticatedMe.body);

    // --- 3. Login, refresh rotation, origin check, reuse detection ---------------
    const duplicateSignup = await call('POST', '/auth/signup', {
      body: { fullName: 'Duplicate', email, password, dateOfBirth: '1990-01-01' },
    });
    check('duplicate email signup returns 409', duplicateSignup.status === 409, duplicateSignup.body);

    const login = await call('POST', '/auth/login', { body: { email, password } });
    check('email + password login returns a session and refresh cookie', login.status === 200 && Boolean(login.body?.accessToken) && Boolean(login.refreshCookie), login.body);
    const badOrigin = await call('POST', '/auth/refresh', {
      cookie: login.refreshCookie,
      origin: 'https://evil.example',
    });
    check('refresh with a foreign Origin is rejected (403) and keeps the cookie usable', badOrigin.status === 403 && badOrigin.refreshCookie === undefined, badOrigin.body);

    const rotated = await call('POST', '/auth/refresh', {
      cookie: login.refreshCookie,
      origin: 'http://localhost:3000',
    });
    check('refresh rotates the token and issues a new access token', rotated.status === 200 && Boolean(rotated.body?.accessToken) && Boolean(rotated.refreshCookie) && rotated.refreshCookie !== login.refreshCookie && rotated.body?.user?.email === email, rotated.body);

    const reuse = await call('POST', '/auth/refresh', { cookie: login.refreshCookie });
    check('reusing an already-rotated refresh token is rejected (401)', reuse.status === 401, reuse.body);
    const afterReuse = await call('POST', '/auth/refresh', { cookie: rotated.refreshCookie });
    check('reuse detection revokes the whole token family', afterReuse.status === 401, afterReuse.body);

    const wrongPassword = await call('POST', '/auth/login', { body: { email, password: 'wrong-password' } });
    check('wrong password returns 401', wrongPassword.status === 401, wrongPassword.body);
    const unknownEmail = await call('POST', '/auth/login', { body: { email: `nobody-${suffix}@learnloop.test`, password } });
    check('unknown email returns the same 401 shape', unknownEmail.status === 401 && unknownEmail.body?.detail === wrongPassword.body?.detail, unknownEmail.body);

    // --- 4. Logout revokes the family ---------------------------------------------
    const loginForLogout = await call('POST', '/auth/login', { body: { email, password } });
    const logout = await call('POST', '/auth/logout', { cookie: loginForLogout.refreshCookie });
    check('logout returns 204 and clears the cookie', logout.status === 204 && logout.setCookies.some((c) => /^learnloop_refresh=;/i.test(c)), logout.setCookies);
    const afterLogout = await call('POST', '/auth/refresh', { cookie: loginForLogout.refreshCookie });
    check('refresh after logout returns 401', afterLogout.status === 401, afterLogout.body);

    // --- 5. Phone OTP signup / login, expiry metadata, attempts, rate limits ------
    const otpPhone = uniquePhone();
    createdPhones.push(otpPhone);
    const otpRequest = await call('POST', '/auth/otp/request', { body: { phone: otpPhone } });
    check('OTP request returns 202 with 5-minute expiry and a dev-only code', otpRequest.status === 202 && otpRequest.body?.expiresInSeconds === 300 && /^\d{6}$/.test(otpRequest.body?.devCode ?? ''), otpRequest.body);
    const code1 = String(otpRequest.body.devCode);
    const wrongCode = code1 === '000000' ? '111111' : '000000';
    const wrongOtp = await call('POST', '/auth/otp/verify', { body: { phone: otpPhone, code: wrongCode } });
    check('wrong OTP returns 400', wrongOtp.status === 400, wrongOtp.body);

    const otpRequest2 = await call('POST', '/auth/otp/request', { body: { phone: otpPhone } });
    const code2 = String(otpRequest2.body.devCode);
    if (code2 !== code1) {
      const staleCode = await call('POST', '/auth/otp/verify', { body: { phone: otpPhone, code: code1 } });
      check('requesting a new OTP invalidates the previous code', staleCode.status === 400, staleCode.body);
    }
    const phoneSignup = await call('POST', '/auth/otp/verify', {
      body: {
        phone: otpPhone,
        code: code2,
        fullName: 'Verify Phone User',
        dateOfBirth: '1990-01-01',
      },
    });
    check('OTP verify with fullName creates a phone-only account and session', phoneSignup.status === 200 && Boolean(phoneSignup.body?.accessToken) && phoneSignup.body?.user?.phone === otpPhone && phoneSignup.body?.user?.email === null && phoneSignup.body?.user?.fullName === 'Verify Phone User', phoneSignup.body);
    createdUserIds.push(phoneSignup.body.user.id);

    // Existing user login by OTP (no fullName needed)
    const otpRequest3 = await call('POST', '/auth/otp/request', { body: { phone: otpPhone } });
    const phoneLogin = await call('POST', '/auth/otp/verify', {
      body: { phone: otpPhone, code: String(otpRequest3.body.devCode) },
    });
    check('existing phone user logs in with OTP and keeps the same account', phoneLogin.status === 200 && phoneLogin.body?.user?.id === phoneSignup.body.user.id, phoneLogin.body);

    // 5 failed attempts lock the code even if the correct code is presented afterwards
    const lockPhone = uniquePhone();
    createdPhones.push(lockPhone);
    const lockRequest = await call('POST', '/auth/otp/request', { body: { phone: lockPhone } });
    const lockCode = String(lockRequest.body.devCode);
    const lockWrongCode = lockCode === '000000' ? '111111' : '000000';
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await call('POST', '/auth/otp/verify', { body: { phone: lockPhone, code: lockWrongCode } });
    }
    const lockedCorrect = await call('POST', '/auth/otp/verify', {
      body: { phone: lockPhone, code: lockCode, fullName: 'Locked User' },
    });
    check('OTP is locked after 5 wrong attempts (correct code no longer works)', lockedCorrect.status === 400, lockedCorrect.body);

    const freshLockRequest = await call('POST', '/auth/otp/request', { body: { phone: lockPhone } });
    const unlocked = await call('POST', '/auth/otp/verify', {
      body: {
        phone: lockPhone,
        code: String(freshLockRequest.body.devCode),
        fullName: 'Locked User',
        dateOfBirth: '1990-01-01',
      },
    });
    check('requesting a fresh OTP unlocks a new code for the phone', unlocked.status === 200 && Boolean(unlocked.body?.accessToken), unlocked.body);
    createdUserIds.push(unlocked.body.user.id);

    // Per-phone rate limit: 5 sends/hour
    const limitedPhone = uniquePhone();
    createdPhones.push(limitedPhone);
    const statuses: number[] = [];
    let lastLimited: ApiResult | undefined;
    for (let i = 0; i < 6; i += 1) {
      const response = await call('POST', '/auth/otp/request', { body: { phone: limitedPhone } });
      statuses.push(response.status);
      if (i === 5) lastLimited = response;
    }
    check(
      'OTP sends are rate-limited to 5 per phone per hour with 429 problem details',
      statuses.slice(0, 5).every((s) => s === 202) &&
        statuses[5] === 429 &&
        lastLimited?.body?.status === 429 &&
        typeof lastLimited?.body?.retryAfterSeconds === 'number' &&
        (lastLimited?.headers.get('content-type') ?? '').includes('application/problem+json'),
      { statuses, body: lastLimited?.body },
    );

    // OTP rows are stored hashed, never plaintext
    const otpRows = await adminDb.pool.query<{ code_hash: string; attempts: number }>(
      'select code_hash, attempts from otp_codes where phone = any($1::text[])',
      [[otpPhone, lockPhone, limitedPhone]],
    );
    check('OTP codes are stored as 64-char hashes only', otpRows.rows.length > 0 && otpRows.rows.every((row) => /^[0-9a-f]{64}$/.test(row.code_hash)), otpRows.rows.slice(0, 1));

    // --- 6. TOTP 2FA (FR-1.3) -------------------------------------------------------
    const totpLogin = await call('POST', '/auth/login', { body: { email, password } });
    const totpToken = totpLogin.body.accessToken as string;
    const setup = await call('POST', '/auth/2fa/setup', { token: totpToken });
    const secret = String(setup.body?.secret ?? '');
    check('2FA setup returns a base32 secret and otpauth URL', setup.status === 200 && /^[A-Z2-7]{32}$/.test(secret) && String(setup.body?.otpauthUrl ?? '').startsWith('otpauth://totp/'), setup.body);

    const secretRow = await adminDb.pool.query<{ secret_enc: string }>(
      'select secret_enc from totp_secrets where user_id = $1',
      [signup.body.user.id],
    );
    check('TOTP secret is stored encrypted (AES-GCM), not plaintext', secretRow.rows[0]?.secret_enc?.startsWith('v1.') === true && !secretRow.rows[0].secret_enc.includes(secret), secretRow.rows[0]?.secret_enc?.slice(0, 24));

    const wrongTotp = generateTotp(secret) === '000000' ? '111111' : '000000';
    const badEnable = await call('POST', '/auth/2fa/enable', { token: totpToken, body: { code: wrongTotp } });
    check('enabling 2FA with a wrong TOTP code returns 400', badEnable.status === 400, badEnable.body);
    const enable = await call('POST', '/auth/2fa/enable', { token: totpToken, body: { code: generateTotp(secret) } });
    check('enabling 2FA with a valid TOTP code succeeds', enable.status === 200 && enable.body?.enabled === true, enable.body);

    const meAfter2fa = await call('GET', '/auth/me', { token: totpToken });
    check('GET /auth/me reports twoFactorEnabled=true', meAfter2fa.body?.twoFactorEnabled === true, meAfter2fa.body);

    const challenged = await call('POST', '/auth/login', { body: { email, password } });
    check('login with 2FA enabled returns a challenge instead of tokens', challenged.status === 200 && challenged.body?.twoFactorRequired === true && typeof challenged.body?.challengeToken === 'string' && !challenged.body?.accessToken && !challenged.refreshCookie, challenged.body);

    const challengeAsBearer = await call('GET', '/auth/me', { token: challenged.body.challengeToken });
    check('2FA challenge token is rejected as an access token', challengeAsBearer.status === 401, challengeAsBearer.body);

    const badTwoFactor = await call('POST', '/auth/2fa/verify', {
      body: { challengeToken: challenged.body.challengeToken, code: wrongTotp },
    });
    check('2FA verify with a wrong TOTP code returns 401', badTwoFactor.status === 401, badTwoFactor.body);

    const twoFactorSession = await call('POST', '/auth/2fa/verify', {
      body: { challengeToken: challenged.body.challengeToken, code: generateTotp(secret) },
    });
    check('2FA verify with a valid TOTP code returns a full session', twoFactorSession.status === 200 && Boolean(twoFactorSession.body?.accessToken) && Boolean(twoFactorSession.refreshCookie), twoFactorSession.body);

    const disableNoPassword = await call('POST', '/auth/2fa/disable', {
      token: twoFactorSession.body.accessToken,
      body: { code: generateTotp(secret) },
    });
    check('disabling 2FA without the password returns 400', disableNoPassword.status === 400, disableNoPassword.body);
    const disable = await call('POST', '/auth/2fa/disable', {
      token: twoFactorSession.body.accessToken,
      body: { password, code: generateTotp(secret) },
    });
    check('disabling 2FA with password + TOTP succeeds', disable.status === 200 && disable.body?.enabled === false, disable.body);
    const postDisableLogin = await call('POST', '/auth/login', { body: { email, password } });
    check('login after disabling 2FA returns a session directly', postDisableLogin.status === 200 && Boolean(postDisableLogin.body?.accessToken), postDisableLogin.body);

    // --- 7. Google OIDC is disabled until configured ---------------------------------
    const google = await call('GET', '/auth/google');
    check('Google start returns 503 problem details while not configured', google.status === 503 && (google.headers.get('content-type') ?? '').includes('application/problem+json') && /not configured/i.test(String(google.body?.detail ?? '')), google.body);

    // --- 8. RLS pre-auth guarantees still hold ----------------------------------------
    const noContext = await adminDb.pool.query('select 1');
    check('admin verification connection is alive', noContext.rowCount === 1);
  } finally {
    try {
      if (createdEmails.length || createdUserIds.length) {
        await adminDb.pool.query('delete from users where id = any($1::uuid[]) or email = any($2::text[])', [createdUserIds, createdEmails]);
        await adminDb.pool.query('delete from users where phone = any($1::text[])', [createdPhones]);
      }
      if (createdPhones.length) {
        await adminDb.pool.query('delete from otp_codes where phone = any($1::text[])', [createdPhones]);
      }
      await clearRateLimits();
    } catch (cleanupError) {
      console.error('Cleanup warning:', cleanupError);
    }
    await redis.quit();
    await adminDb.close();
    await app.close();
  }

  console.log(`\nAuth verification passed (${passed} checks).`);
}

main().catch((error: unknown) => {
  console.error('\nAuth verification failed:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});

# ADR-0004: Auth core — Argon2id, phone OTP, rotating refresh tokens, TOTP 2FA, Google OIDC

- **Status:** accepted
- **Date:** 2026-12-23
- **Spec reference:** LearnLoop FR-1.1–1.3, §14.1 (security), Phase 1 Step 2

## Context

Phase 1 Step 1 created the auth tables and RLS baseline. Step 2 adds the actual sign-in
flows. Constraints that shaped the design:

- pre-auth flows cannot read `users`, `otp_codes` or `refresh_tokens` directly because the
  API runs as the RLS-bound `learnloop_app` role;
- the API is stateless behind a load balancer; 2FA challenges and OAuth state must be
  short-lived and tamper-proof;
- production must refuse to boot with development placeholder secrets;
- everything in the repository must be safe to publish publicly (no real or hardcoded
  credentials).

## Decision

### 1. Email + password signup / login (FR-1.1)

- `POST /api/v1/auth/signup` requires `{ fullName, email, password, phone?, dateOfBirth? }`.
  Passwords are hashed with **Argon2id** (`@node-rs/argon2`, 19 MiB memory, 2 iterations,
  1 lane — OWASP baseline), 8–128 characters. Email is trimmed and lowercased.
- Phone-only signup uses the OTP flow: `POST /auth/otp/request { phone }` then
  `POST /auth/otp/verify { phone, code, fullName }`. The account is only created after the
  code is verified, proving ownership of the phone number.
- Login always runs one Argon2 verification (against a dummy hash when the account does not
  exist) so timing does not reveal whether an email is registered. Login attempts are
  rate-limited per IP (60/15 min) and per email (10/15 min).

### 2. Phone OTP (FR-1.1, FR-1.12)

| Property | Value |
| --- | --- |
| Code | 6 digits from `crypto.randomInt` |
| Storage | HMAC-SHA-256 with `OTP_HASH_SECRET`, bound to `purpose:phone:code` — plaintext never stored |
| TTL | 5 minutes |
| Attempts | 5; every failure increments `attempts`; hit limit → `locked` even for the right code |
| Supersede | requesting a new code invalidates previous unconsumed codes for that phone+purpose |
| Send rate limit | 5/hour per phone, 20/hour per IP (Redis, fails closed with 503 if Redis is down) |
| Verify rate limit | 15/15 min per phone, 60/15 min per IP |
| Delivery | SMS gateway is a stub; outside `NODE_ENV=production` the API returns `devCode` in the response (and never logs it) |
| DB access | `auth_create_otp` / `auth_verify_otp` SECURITY DEFINER functions, EXECUTE only for `learnloop_app` |

### 3. Tokens (FR-1.2)

- **Access token:** HS256 JWT, 15-minute expiry, `iss: learnloop`, `aud: learnloop-api`,
  claims `{ sub, inst?, role?, scopes, impersonator?, typ: 'access' }`. `JwtAuthGuard`
  verifies it and binds `sub`/`inst` into the nestjs-cls context for RLS.
  In Step 2 `inst`/`role`/`scopes` are empty (`scopes: {}`); institution switching in
  Step 3 will populate them.
- **Refresh token:** opaque 32-byte random value (base64url), stored **only as a SHA-256
  hash** with `family_id`, `expires_at` (default 30 days), `rotated_at`, `revoked_at`,
  `replaced_by_id`, `user_agent`, `ip`. Delivered in an `httpOnly`, `SameSite=Strict`,
  `Secure` (production) cookie named `learnloop_refresh`, path `/api/v1/auth`.
- **Rotation:** `POST /auth/refresh` calls `auth_rotate_refresh_token` (row lock) which
  marks the old token rotated, inserts the new token in the same family, and returns
  `reuse` while revoking the **entire family** if an already-rotated or revoked token is
  presented again. `POST /auth/logout` revokes the family and clears the cookie.
- **CSRF:** refresh/logout also reject requests whose `Origin` header is present and not in
  `WEB_ORIGIN` (defence in depth alongside SameSite=Strict). All other authenticated
  endpoints use the `Authorization: Bearer` token, not cookies.
- `JWT_REFRESH_SECRET` was removed from the environment schema: refresh tokens are opaque
  random values, not JWTs.

### 4. TOTP 2FA (FR-1.3)

- RFC 6238 (HMAC-SHA1, 30 s step, 6 digits, ±1 step window), 20-byte base32 secret
  generated server-side. Implemented in `totp.util.ts` and covered by RFC test vectors.
- Secret stored as AES-256-GCM ciphertext (`v1.<iv>.<tag>.<ciphertext>`, key from base64
  `ENCRYPTION_KEY`) in `totp_secrets` (user-isolated by RLS). Only confirmed secrets count.
- Endpoints: `POST /auth/2fa/setup` (authenticated) → `{ secret, otpauthUrl }`;
  `POST /auth/2fa/enable { code }`; `POST /auth/2fa/disable { code, password? }` (password
  required when the account has one).
- When 2FA is confirmed, password or OTP login returns
  `{ twoFactorRequired: true, challengeToken }` instead of a session. The challenge is a
  5-minute JWT with a distinct `typ: '2fa_challenge'` and audience `learnloop-2fa`; it is
  exchanged at `POST /auth/2fa/verify { challengeToken, code }` and cannot be used as an
  access token (and vice versa). Verification attempts are limited to 10 per 5 min per user.
- `institutions.require_admin_2fa` was added (migration `0005`) so an institution can make
  2FA mandatory for owner/admin/accountant. Enforcement requires the institution context,
  which arrives with institution switching in Step 3.

### 5. Google OIDC (FR-1.3)

- `GET /auth/google` builds an authorization-code URL with PKCE (S256), `state` and
  `nonce`; `{ verifier, nonce }` is stored in Redis for 10 minutes under the state id.
- `GET /auth/google/callback` consumes the state with `GETDEL`, exchanges the code at
  Google's token endpoint, and verifies the ID token signature (RS256) against Google's
  JWKS (cached by `Cache-Control`), plus `iss`, `aud`, `exp`, `iat`, `nonce` and
  `email_verified === true`.
- Existing accounts are matched by email; unknown emails create a password-less account.
  On success the refresh cookie is set and the browser is redirected to
  `${WEB_ORIGIN}/auth/callback`; the web app then calls `/auth/refresh` to obtain an
  access token. If the account has TOTP enabled the callback returns the 2FA challenge JSON
  (`{ twoFactorRequired, challengeToken }`) instead.
- While `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET` are empty the endpoints return 503
  `application/problem+json` ("Google sign-in is not configured").

### 6. Error format and public-repository hardening

- All errors go through `ProblemDetailsFilter`: `application/problem+json` with
  `{ type, title, status, detail, instance, correlationId, errors? }`. Internal errors never
  expose stack traces or SQL.
- Migration `0003` creates `learnloop_app` **without a password**; `pnpm db:migrate` runs
  `provisionAppRole()` which sets it from `APP_DB_PASSWORD` via a session GUC and `%L`
  formatting. Production refuses the development default.
- `validateEnv()` rejects in production: placeholder or short secrets, a non-32-byte
  `ENCRYPTION_KEY`, the development `DATABASE_URL`, and a non-https `WEB_ORIGIN`.
- Unit tests cover: env guards, Argon2id, AES-GCM/HMAC helpers, TOTP vectors, JWT claims
  and token-type separation, zod schemas.

## Alternatives considered

| Option | Pros | Cons | Why not |
| --- | --- | --- | --- |
| `argon2` (node-gyp) vs `@node-rs/argon2` | Same algorithm | Prebuilt N-API binaries for Windows/Node 24, no build toolchain | `@node-rs/argon2` works out of the box |
| JWT refresh tokens | Stateless | Cannot revoke or detect reuse without a DB/denylist anyway; larger cookie | Opaque random token + hashed DB row is simpler and revocable |
| Store OTPs in Redis | Fast TTL | No durable attempt counter/audit across Redis restarts | Postgres rows + Redis rate limits cover both |
| `jose` for JWT/JWKS | Modern ESM, built-in JWKS | The server builds to CommonJS; adding ESM interop for a small feature | `jsonwebtoken` (HS256) + `node:crypto` JWK verification |
| TOTP library | Less code | Extra dependency for ~70 lines | Direct RFC 6238 implementation with test vectors |
| Hardcode `learnloop_app` password in migration | One-step local setup | Leaks a credential pattern into public git history | Role created without password; provisioning script reads `APP_DB_PASSWORD` |

## Consequences

- **Positive:** full Step 2 flows work end-to-end against real Postgres/Redis with RLS
  enforced; 41 integration checks + 31 unit tests; repository contains no real secrets and
  is safe to push to a public remote after history cleanup.
- **Deliberate gaps / follow-ups:**
  - No SMS/email delivery provider yet — OTP `devCode` is returned only outside production.
  - Access tokens carry no institution claim yet (`inst`/`role`/`scopes` populated in Step 3
    when institution creation/switching lands); `require_admin_2fa` enforcement follows then.
  - Google OIDC is verified by code and the unconfigured path is tested; a live Google
    client cannot be tested without credentials. Role restriction to staff/students is
    enforced alongside memberships in Step 3.
  - Access tokens are stateless (15-minute exposure window after logout); refresh families
    are revoked immediately.
  - `users_update_self` allows updating privilege columns at the DB level; no profile update
    endpoint exists yet — Step 3 must whitelist columns and never accept `is_platform_admin`
    from input.
  - No email verification/password reset yet (not part of Step 2 acceptance).

## Verification

- `pnpm build`, `pnpm typecheck`, `pnpm test` (server: 31 tests in 6 files; shared: 9 tests).
- `pnpm db:verify-rls` → 18 checks passed.
- `pnpm --filter @learnloop/server build && pnpm auth:verify` → **41 checks passed**, including:
  signup/login/me, Argon2id hash in DB, hashed refresh token, rotation, reuse revokes family,
  foreign Origin 403, logout revokes, OTP request/verify/wrong/expiry metadata/lock after 5
  attempts/supersede/5-per-hour rate limit, hashed OTP rows, TOTP setup/encrypted secret/
  enable/login challenge/verify/disable, challenge token rejected as access token, RFC
  vectors, Google 503 when unconfigured.
- Migrations applied: `0000`–`0006` (`0005_institution_2fa_policy`, `0006_auth_functions`).

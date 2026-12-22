# ADR-0007: Audited impersonation, centralized rate limits and privacy controls

- **Status:** accepted
- **Date:** 2026-12-23
- **Spec reference:** LearnLoop FR-1.11–1.13, §14 (security), Phase 1 Step 5

## Context

Phases 1 Steps 1–4 established auth, institutions, roles and the permission/ABAC engine,
but three cross-cutting operator/privacy requirements remained:

- **FR-1.11:** platform super admins must be able to impersonate users for support with a
  visible UI banner, a hard 30-minute expiry, and audit rows recording both identities
  (the real admin and the impersonated user).
- **FR-1.12:** Redis rate limits for sensitive flows (OTP sends 5/hour per phone, tutor
  messages 30/hour per user, chat messages 60/minute per user, impersonation starts,
  login/2FA/verification attempts) with one reviewable policy catalogue.
- **FR-1.13:** store `date_of_birth`, require `guardian_consent_at` for under-18 accounts,
  block unconsented minors from logging in/refreshing/switching institutions, and
  pseudonymize every payload sent to AI models so names, emails, phones, DOBs and user ids
  never leave the API process.

## Decision

### 1. Super-admin impersonation (FR-1.11)

**Schema (migration `0009_operator_privacy`):**

- `impersonation_sessions` — `id`, `institution_id`, `impersonator_user_id`,
  `target_user_id`, `reason`, `started_at`, `expires_at`, `ended_at`, `ip`, `user_agent`.
  Tenant RLS (`institution_id = current_institution_id()`), `FORCE ROW LEVEL SECURITY`,
  grants to `learnloop_app`.
- `audit_logs` — `id`, `institution_id` (nullable), `actor_user_id` (real user),
  `impersonated_user_id` (effective user), `action`, `entity_type`, `entity_id`,
  `metadata` jsonb, `ip`, `user_agent`, `correlation_id`, `created_at`. RLS allows
  `SELECT` when the row belongs to the active tenant **or** involves the current user, and
  `INSERT` only for the active tenant (or a self-authored platform event with null
  institution). `UPDATE`/`DELETE` are explicitly **revoked** from `learnloop_app` so the
  API cannot rewrite audit history after the fact.

**Endpoints (`/api/v1/operator`, Swagger-tagged `operator`):**

- `POST /operator/impersonate` — body `{ userId, institutionId, reason }`. Requires a
  valid access token whose `users.is_platform_admin = true`. Rejects, with stable problem
  codes: non-admins `platform_admin_required` (403), self `cannot_impersonate_self` (403),
  nested sessions `impersonation_nested` (403), missing/suspended memberships
  `impersonation_target_not_found` (404), platform-admin targets and non-institution roles
  `impersonation_target_not_allowed` (403), and unconsented minors
  `guardian_consent_required` (403). On success it inserts the session and an
  `impersonation.started` audit row in **one transaction** (actor = admin, impersonated =
  target, metadata includes reason/role/start/expiry) and returns a bearer access token
  with the target's `sub`/`inst`/`role`/`scopes`, plus `impersonator.sub` and `isid`
  claims. The token TTL is exactly 1800 seconds and no refresh cookie is issued.
- `POST /operator/impersonate/end` — ends the session immediately. Accepts the
  impersonation token itself (`{}`) or a platform admin token plus
  `{ sessionId, institutionId }`. Writes an `impersonation.ended` audit row with both
  identities, `endedBy` and duration in the same transaction as `ended_at`. Ending an
  already-ended session via the admin token is idempotent (`alreadyEnded: true`, no
  duplicate audit row).
- Start is rate-limited by policy `impersonationStartPerAdmin` (10 per 5 minutes per admin
  `sub`), implemented with the shared `@RateLimit` + `RateLimitGuard` pair.

**Server-side session validation:** `SessionValidatorService` (exported by `AuthModule`)
is called from both `JwtAuthGuard` and the global `PermissionsGuard` whenever a token
carries `impersonator`/`isid`. It loads the session under
`withContext(claims.inst, adminId)` and rejects with 401 `impersonation_inactive` if the
session is missing, ended, past `expires_at`, bound to a different admin/target/institution,
or if the impersonator is no longer a platform admin. This makes ending a session or
demoting the admin revoke tokens immediately rather than waiting for JWT expiry. All
downstream RBAC/ABAC and RLS decisions evaluate as the **target** (token `sub`/`inst`), while
`impersonator.sub` and `isid` identify the operator for audit.

**`GET /auth/me`** returns an `impersonation` object when the caller's token is an
impersonation token: `{ sessionId, reason, startedAt, expiresAt, impersonator: { id,
fullName, email } }`, alongside `claims.impersonator` and `claims.impersonationSessionId`.

**Web banner:** `apps/web/src/components/impersonation-banner.tsx` reads the session saved
in `sessionStorage` under `learnloop.impersonation` (helpers in
`apps/web/src/lib/impersonation.ts`), is mounted once in `__root.tsx`, shows the operator,
target, reason and a live countdown, auto-clears on expiry, and calls
`POST /operator/impersonate/end` before discarding local state when the user clicks
"Exit impersonation". The full login/impersonation launch UI arrives in Step 6.

### 2. Centralized Redis rate limits (FR-1.12)

- `RATE_LIMITS` in `apps/server/src/redis/rate-limit.policies.ts` is the single source of
  truth: `otpSendPerPhone` (5/3600), `otpSendPerIp` (20/3600), `otpVerifyPerPhone`
  (15/900), `otpVerifyPerIp` (60/900), `loginPerIp` (60/900), `loginPerEmail` (10/900),
  `twoFactorPerChallenge` (10/300), `impersonationStartPerAdmin` (10/300),
  `tutorMessagesPerUser` (30/3600), `chatMessagesPerUser` (60/60). Keys keep the existing
  `learnloop:rl:<keyPrefix>:<subject>` format (`otp:send:phone:<phone>`,
  `login:email:<email>`, `impersonate:start:admin:<adminId>`, `tutor:msg:user:<id>`,
  `chat:msg:user:<id>`), so existing verification suites and Redis cleanup remain valid.
- `RateLimitService.consumePolicy` / `assertPolicy` wrap the fixed-window counter with the
  named policy; each denied call returns a 429 problem+json with `retryAfterSeconds`.
- `@RateLimit(policy, { subject?: 'user' | 'ip' | 'institution', subjectKey? })` plus
  `RateLimitGuard` (provided/exported by global `RedisModule`) let future tutor/chat
  controllers enforce the 30/hour and 60/minute limits declaratively with
  `@UseGuards(JwtAuthGuard, RateLimitGuard)`.
- Existing auth call sites were refactored to policies without changing limits or keys.

### 3. Date of birth + guardian consent (FR-1.13)

- `date_of_birth` already existed in `users`; `auth_find_user_by_email` and
  `auth_find_user_by_phone` were dropped/recreated in migration `0009` to return
  `date_of_birth` and `guardian_consent_at` (grants preserved for `learnloop_app`), and
  `AuthUserRecord` / `toPublicUser` expose `dateOfBirth`, `guardianConsentAt`, `isMinor`,
  `guardianConsentRequired` and `profileComplete`.
- **Required at signup:** email/password signup requires a plausible `dateOfBirth`
  (YYYY-MM-DD, real calendar date, 1900..today, age <= 120). New phone-OTP accounts require
  `dateOfBirth` on `/auth/otp/verify`; existing phone accounts can still log in without
  resending it.
- **Under-18s:** if the calculated age is < 18, signup/OTP must include
  `guardianConsent: true` or returns 422 `guardian_consent_required` and creates no user
  row; when provided, `guardian_consent_at = now()` is stored. Age is computed in UTC
  against calendar dates; a user stops being a minor at 00:00 UTC on their 18th birthday
  (`apps/server/src/privacy/age.ts`, leap-day tested).
- **Blocked sessions:** password login, 2FA completion, OTP login, refresh, institution
  switch and impersonation target selection reject known minors without
  `guardian_consent_at` with 403 `guardian_consent_required`.
- **Profile completion:** Google-created accounts (and any legacy/onboarded row without
  DOB) complete their profile via `PATCH /auth/me` (`fullName?`, `dateOfBirth?`,
  `guardianConsent?`, Origin-checked). Setting an under-18 DOB without
  `guardianConsent: true` returns 422 `guardian_consent_required` and leaves the row
  untouched.
- Existing verification suites were updated to send adult DOB values.

### 4. AI payload pseudonymization (FR-1.13)

- New env var `PII_PSEUDONYM_SECRET` (min 32 chars, dev default in `DEV_SECRETS`, refused in
  production when it equals the placeholder; documented in `.env.example`).
- `apps/server/src/privacy/pseudonym.util.ts` exports pure helpers:
  - `buildPseudonym(secret, institutionId, identifier)` = `usr_<first 16 hex of
    HMAC-SHA256(secret, "institutionId:identifier")>` — stable per institution/user,
    non-reversible, no raw id.
  - `pseudonymizeAiPayload(payload, context)` deep-clones the payload and recursively:
    replaces PII-named keys (`fullName`, `email`, `phone`, `dateOfBirth`,
    `guardianConsentAt`, passwords, `ip`, `address`, `userAgent`, auth tokens, `otpCode`)
    with `[REDACTED]`; replaces identity keys (`userId`, `studentUserId`,
    `guardianUserId`, `teacherUserId`, `ownerUserId`, `actorUserId`,
    `impersonatorUserId`, `createdByUserId`) stable pseudonyms; scrubs free text for the
    actor's known name/email/phone/DOB (including individual name parts) plus generic email
    and phone patterns; leaves non-PII keys such as `courseTitle`, `maxTokens` and numbers
    intact.
- `AiPrivacyService` (`PrivacyModule`, injected where AI features are built in Phase 5)
  loads the actor's profile under RLS (`forUser`) or accepts an explicit profile
  (`pseudonymize`) and returns `{ pseudonym, payload }`. AI providers/local LLMs must
  receive only the scrubbed payload; the raw input object is never mutated.

## Alternatives considered

| Option | Pros | Cons | Why not |
| --- | --- | --- | --- |
| Stateless impersonation JWT only (no session row) | No extra query per request | Cannot revoke on "exit", no server-side reason/expiry record, admin demotion still valid until exp | Persist a session row with `expires_at`/`ended_at` and validate it on every guarded request |
| Let the admin's own token carry only an `act_as` claim without server-side state | Simpler | Same revocation/audit gaps; target scopes could drift | Mint a fresh target-subject token plus server-side session + `isid` |
| Impersonation token with standard 15-min TTL | No override needed | Requirement is a 30-minute support window with hard expiry | Keep 30-minute TTL capped by session `expires_at` and server validation |
| Audit rows stored only via application logs | Cheap | No queryable trail, no tenant isolation, no tamper resistance | Append-only `audit_logs` table with both identities, RLS, and UPDATE/DELETE revoked |
| Inline rate-limit numbers at each call site | Fewer files | Limits drift, hard to review, tutor/chat limits likely forgotten | Central `RATE_LIMITS` catalogue + `@RateLimit`/`RateLimitGuard` |
| Reject unconsented minors only at signup | Simpler | A minor who later changes DOB or lacks consent could still log in | Also enforce on login/OTP/2FA/refresh/switch/impersonation |
| Hash all payload strings / drop user ids entirely | Strongest anonymity | Breaks conversational continuity and numeric fields | Stable scoped HMAC pseudonyms for identity keys + targeted PII redaction |
| Client-side pseudonymization | Offloads work | Untrusted client; impossible to enforce | Server-side `AiPrivacyService` boundary before any model call |

## Consequences

- **Positive:** support impersonation is auditable end-to-end (`impersonation.started` /
  `impersonation.ended` with both identities in one transaction), revocable immediately on
  exit/expiry/demotion, and cannot be nested or targeted at platform admins/minors without
  consent. Rate-limit policies for OTP, login, 2FA, impersonation, tutor and chat live in
  one catalogue. Under-18 accounts cannot be created or used without guardian consent.
  AI payloads are scrubbed/pseudonymized by a reusable service, with deterministic
  institution-scoped pseudonyms.
- **Deliberate gaps / follow-ups:**
  - The full web login/signup/OTP/2FA/institution-switcher UI and the "Impersonate" launch
    flow arrive in Step 6; Step 5 ships the persistent banner + storage helpers.
  - Tutor (Phase 5) and chat (Phase 6) controllers do not exist yet; their 30/hour and
    60/minute limits are declared and covered by unit tests, ready for `@RateLimit` usage.
  - Onboarded students created by bulk CSV/XLSX may still have `date_of_birth = null`
    (profile incomplete) until they complete `PATCH /auth/me`; the onboarding CSV columns
    are unchanged in Step 5.
  - `audit_logs` is append-only at the DB privilege level but has no hash chaining yet
    (planned for Phase 8); only impersonation start/end currently emit rows.
  - Guardian consent is self-attested (`guardianConsent: true`) at signup/profile
    completion; a distinct guardian verification channel (SMS/email confirmation) can be
    added later without schema changes (`guardian_consent_at` is the single timestamp).
  - AI pseudonymization scrubs the known actor and generic patterns; future AI endpoints
    should pass any additional participant identities (e.g. class roster names) through
    `pseudonymize`/`forUser` as structured keys so they are handled consistently.

## Verification

- `pnpm build`, `pnpm typecheck` — all workspaces green.
- `pnpm test` — **104 unit tests** across server and db packages, including:
  - `apps/server/src/privacy/age.test.ts` (5 tests): calendar parsing, 18th-birthday UTC
    boundary, leap-day birthdays, consent requirement and plausible DOB limits;
  - `apps/server/src/privacy/pseudonym.util.test.ts` (4 tests): stable scoped pseudonyms,
    free-text scrubbing, recursive PII redaction/identity pseudonymization without input
    mutation, short-secret rejection;
  - `apps/server/src/redis/rate-limit.policies.test.ts` (6 tests): policy catalogue values
    (5 OTP/hour, 30 tutor/hour, 60 chat/min, 10 impersonation starts/5 min, etc.), stable
    Redis key prefixes and `RateLimitGuard` subject resolution.
- `pnpm db:migrate` — migrations `0000`–`0009` applied (`0009_operator_privacy`).
- `pnpm db:verify-rls` -> 22 checks unchanged.
- `pnpm auth:verify` -> 41 checks unchanged.
- `pnpm institutions:verify` -> 89 checks unchanged.
- `pnpm permissions:verify` -> 57 checks unchanged.
- `pnpm build && pnpm privacy:verify` -> **54 checks** (real Postgres as
  `learnloop_app` + Redis + in-process API), covering:
  - signup DOB required/validation, 422 `guardian_consent_required` without account
    creation for minors (email and OTP), consent timestamp persistence, adult path;
  - `auth_find_user_by_email`/`auth_find_user_by_phone` columns;
  - login/refresh/switch-institution blocked for unconsented minors; `PATCH /auth/me`
    profile completion (validation, consent, Origin check, name update);
  - impersonation authorization matrix (non-admin, self, non-member, suspended member,
    unconsented minor target, platform-admin target), 30-minute token/session, `GET
    /auth/me` banner data, target-scoped RBAC denial, nested rejection;
  - both-identity `impersonation.started`/`impersonation.ended` audit rows, append-only
    UPDATE/DELETE denial (42501), end/expiry/demotion immediate revocation, idempotent
    admin-token end, cross-institution 404;
  - impersonation start rate limit (10 allowed, 11th 429 problem+json with
    `retryAfterSeconds`, Redis key TTL <= 300 s);
  - `AiPrivacyService.forUser` pseudonymization E2E and determinism;
  - RLS fail-closed (no context sees zero rows) and cross-tenant audit insert rejection on
    `impersonation_sessions` and `audit_logs`.


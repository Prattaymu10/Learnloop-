# ADR-0005: Institutions, institution switching, guardian linking and bulk onboarding

- **Status:** accepted
- **Date:** 2026-12-23
- **Spec reference:** LearnLoop FR-1.3–1.6, §2.2 (roles/permissions), §14 (security), Phase 1 Step 3

## Context

Steps 1–2 created the RLS baseline and authentication, but access tokens carried no
institution claim yet (`scopes: {}`), there was no way to create an institution or seed its
roles, and no way to bring a real coaching center's roster in. Step 3 adds the tenant
lifecycle and FR-1.4–1.6:

- a signed-in user bootstraps an institution (default branch, owner membership, seeded
  system roles/permissions) and can belong to several institutions;
- switching institution exchanges the session for an access token whose `inst`, `role`
  and `scopes` claims bind all subsequent requests; `require_admin_2fa` is enforced here;
- bulk student onboarding (CSV/XLSX) runs as a BullMQ `io` job that creates accounts,
  enrollments and guardian invites, is idempotent on re-upload and produces a downloadable
  per-row error report;
- guardians link to children through a per-student link code or an SMS invite, with
  many-to-many guardian↔child relationships (child switcher for parents).

Constraints carried from earlier steps: the API runs as the non-superuser `learnloop_app`
role under fail-closed RLS; pre-auth/cross-tenant lookups go through narrow
`SECURITY DEFINER` functions; every error is RFC 9457 `application/problem+json`; the
repository must remain safe to publish (no hardcoded credentials).

## Decision

### 1. Schema (migration `0007_institutions_onboarding`)

| Change | Why |
| --- | --- |
| `student_link_codes` (`institution_id`, `student_user_id`, `code_hash` unique per student, `expires_at`, `created_by`, timestamps) | one active link code per student; rotating replaces it via `onConflictDoUpdate` |
| `enrollments.roll_number` + `enrollments_roll_uq (institution_id, roll_number)` | idempotent re-upload matches an existing student by roll number |
| `refresh_tokens.active_institution_id` | the refresh cookie remembers the active institution across rotations |
| `guardian_invites_pending_uq (institution_id, student_user_id, guardian_phone) WHERE accepted_at IS NULL` | re-upload/creating an invite again reuses the pending invite instead of duplicating it |
| RLS policy for `student_link_codes` (`TO learnloop_app`) | same tenant isolation as other tables |

`institution_id` on `student_link_codes` and all other tables is still derived from
`current_institution_id()` (transaction-local `app.institution_id` GUC); policies fail
closed when context is missing, and `FORCE ROW LEVEL SECURITY` remains on every table.

### 2. SECURITY DEFINER functions (EXECUTE granted only to `learnloop_app`)

| Function | Purpose |
| --- | --- |
| `auth_rotate_refresh_token` (replaced) | carries `active_institution_id` onto the rotated refresh row |
| `auth_list_my_institutions()` | lists a user's memberships without a tenant context (switcher data for `GET /institutions`) |
| `guardian_redeem_student_code(code_hash)` | atomically finds the link code across tenants, creates an active `parent` membership if missing, upserts an active `guardian_links` row and returns the institution/student info. Guardian identity is always derived from `app.user_id`, never from input |
| `guardian_accept_invite(phone, code_hash)` | accepts a pending SMS invite only when the signed-in user's `users.phone` matches the invite phone, updates the invite and creates membership + link |

All use `SET search_path = public, pg_temp`, `REVOKE ALL ... FROM PUBLIC`, and return
`NULL`/typed failure states rather than leaking rows across tenants.

### 3. Institution bootstrap and branches

- `POST /api/v1/institutions { name, slug?, timezone?, branchName? }` — authenticated user
  without an institution context. Generates a unique slug (`slugifyInstitutionName` + random
  suffix unless an explicit slug is supplied; explicit collisions return 409), creates the
  institution, the default branch (`Main Campus` / `MAIN`), the `owner` membership, and
  seeds the 7 institution-scoped roles from `ROLE_DEFINITIONS` with permissions from
  `DEFAULT_ROLE_PERMISSIONS` (`super_admin` is platform-level and never seeded per tenant).
  Everything runs in one transaction inside `withContext(newInstitutionId, userId)` so the
  RLS `WITH CHECK` on `roles`, `memberships`, etc. sees the new tenant.
- `GET /api/v1/institutions` returns memberships for the institution switcher.
- `GET/PATCH /api/v1/institutions/current`, `GET /institutions/current/members`,
  `GET/POST /institutions/current/branches` (branch codes are trimmed/uppercased, unique per
  institution; duplicate code → 409). Until Step 4's permission guard, mutation/list
  endpoints use the coarse `InstitutionGuard` + `@InstitutionRoles('owner', 'admin')`.
- `PATCH /institutions/current` refuses to enable `requireAdmin2fa` while the acting
  owner/admin/accountant does not have confirmed TOTP (403 `two_factor_required`), so a
  policy cannot lock out the administrator who set it.

### 4. Institution switching and mandatory 2FA (FR-1.4, FR-1.3 follow-up)

- `POST /api/v1/auth/switch-institution { institutionId }` verifies an active membership
  (403 `not_a_member` otherwise), resolves the role's `role_permissions` scopes, and:
  - for `owner`, `admin`, `accountant`: if `institutions.require_admin_2fa` is true and the
    user has no confirmed TOTP secret → 403 `two_factor_required`, no token is issued;
  - otherwise mints a 15-minute access token with `{ sub, inst, role, scopes, typ: 'access' }`
    and persists `active_institution_id` on the refresh token behind the cookie
    (rotating the cookie when it is provided).
- `POST /auth/refresh` re-evaluates the active institution on every rotation: if membership
  was removed/suspended or the 2FA policy is now violated, the refreshed access token falls
  back to an unscoped token (`institution: null`, `scopes: {}`) instead of carrying stale
  privileges. The next explicit switch succeeds once the condition is fixed.
- The access token remains stateless for 15 minutes; `JwtAuthGuard` binds `sub`/`inst` into
  the request context which `DatabaseService.withTenant` turns into transaction-local GUCs.

### 5. Guardian linking (FR-1.6)

- **Per-student link code:** 8 characters from the unambiguous alphabet
  `ABCDEFGHJKLMNPQRSTUVWXYZ23456789`, shown as `XXXX-XXXX`, stored only as a peppered HMAC
  (`hashGuardianLinkCode`: `guardian_link_code:<uppercased, non-alphanumeric removed>`).
  `POST /guardians/link-code` generates/rotates a code: students may generate their own
  (`studentUserId` omitted or self), staff with owner/admin/teacher role may generate for any
  student in the institution (`expiresInHours` default 72, max 168). Regenerating replaces
  the previous hash, so old codes stop working immediately.
- **Redemption:** `POST /guardians/link { code }` is authenticated but has no institution
  context; it hashes the code and calls `guardian_redeem_student_code`. Creates the active
  `parent` membership if needed and upserts an active `guardian_links` row
  (`relationship: 'guardian'`). Invalid/expired/self codes return 400 problem details.
- **SMS invite:** `POST /guardians/invites { studentUserId, guardianPhone }` (owner/admin/
  teacher) creates or refreshes a pending invite: 6-digit code from `crypto.randomInt`,
  hashed with `hashOneTimeCode(phone, 'guardian_link', code)`, 7-day TTL, upserted against the
  pending unique index. Outside production the response/job result includes `devCode`/
  `devInvites` because no SMS gateway is wired yet.
- **Acceptance:** `POST /guardians/invites/accept { guardianPhone, code }` requires the
  signed-in user's `users.phone` to equal `guardianPhone` (403 `phone_mismatch` otherwise),
  otherwise returns 400 for wrong/expired codes or 409 when already accepted. On success it
  marks the invite accepted and creates/reuses the parent membership + link through
  `guardian_accept_invite`.
- **Reads:** `GET /guardians/children` (parent child switcher, any active institution
  member) lists linked children; `GET /guardians/links` (owner/admin/teacher) lists the
  institution's active many-to-many pairs for staff.

### 6. Bulk onboarding (FR-1.5)

**API (owner/admin only, 20 uploads/hour/user via Redis):**

- `POST /api/v1/onboarding/students` — multipart field `file`; accepts `.csv` (UTF-8 with
  RFC 4180 quoting) and `.xlsx` (first worksheet, `exceljs`); ≤ 5 MB, ≤ 5000 rows; header
  aliases cover `name/full_name/student_name`, `roll/roll_no/roll_number/admission_no`,
  `section/class/batch/group`, `guardian_phone/guardian_mobile/guardian_contact`. Wrong
  type → 415 `unsupported_file_type`; missing file → 400 `file_required`; too large → 413
  `file_too_large`. The uploaded bytes are stored in Redis
  (`learnloop:onboarding:file:<jobId>`, base64, 24 h TTL) and a BullMQ job named
  `onboarding` is enqueued on the `io` queue with a UUID `jobId` (attempts 1). Returns 202
  `{ jobId, status: 'queued' }`.
- `GET /api/v1/onboarding/jobs/:jobId` — BullMQ state, progress `{ processed, total }`,
  return value summary, or error; unknown/expired/wrong-tenant ids → 404.
- `GET /api/v1/onboarding/jobs/:jobId/report` — downloads the per-row error CSV
  (`row,name,roll,section,guardian_phone,error`) as an attachment; 409 while the job is not
  finished, 404 when missing/expired. The CSV is stored at
  `learnloop:onboarding:report:<jobId>` for 7 days.

**Worker (`apps/server/src/main.worker.ts` → `WorkerModule` → `OnboardingWorker`):**

- Connects with parsed `REDIS_URL` options (`maxRetriesPerRequest: null` is forced for
  BullMQ), `concurrency: 2`, `lockDuration: 120 s`.
- Parses the file; file-level/header errors become a completed job whose report holds
  row-1 error(s) rather than failing the queue.
- Rows are validated (name 1–200 chars, roll 1–60, section 1–100, guardian phone in E.164
  when present; duplicates of roll within the same upload are flagged on later rows).
- Each valid row is processed in its own tenant-scoped transaction:
  - finds an existing enrollment by `(institution_id, roll_number)`; if absent inserts a
    `users` row with an explicit UUID (name only, no credentials invented),
    `set_config('app.user_id', studentId, true)` while inserting the student's membership,
    then restores the staff actor in the GUC; creates the `student` membership, assigns the
    section (creating a `GENERAL` course and active `Academic Session <year>` on first use),
    and creates the enrollment;
  - if a guardian phone is present: an existing active guardian link or existing pending
    unexpired invite counts as "existing"; otherwise creates/refreshes a pending
    `guardian_invites` row with a fresh hashed code (collected as `devInvites` only
    outside production).
- Idempotency: re-uploading the same file matches existing enrollments by roll number,
  updates section if changed, and reuses pending invites/links → zero duplicate users,
  enrollments, memberships or invites.
- Summary returned by the job: `{ totalRows, validRows, errorRows, studentsCreated,
  studentsMatched, enrollmentsCreated, enrollmentsUpdated, invitesCreated, invitesExisting,
  errors: [{ row, message }], devInvites? }`.

### 7. Google role restriction (FR-1.3 follow-up)

`loginWithGoogle` now checks the existing account's active roles: accounts holding only
`parent` memberships are refused with 403 `google_role_not_allowed` (parents/guardians use
phone OTP / guardian linking). New accounts with no membership yet and staff/student roles
are allowed. This function is unit-tested (`auth.service.test.ts`).

## Alternatives considered

| Option | Pros | Cons | Why not |
| --- | --- | --- | --- |
| Pass the onboarding file to the worker via a Postgres job table | Durable, queryable | Another table + cleanup job; file is ephemeral anyway | Redis blob (24 h TTL) + BullMQ job id is enough and the worker does not depend on the API process |
| Keep `active_institution_id` only in the access token | No DB change | Refresh rotation would drop the active institution unless the client re-switches | Persist on the refresh-token row and re-evaluate policy on every rotation |
| Look up link codes directly under RLS | No SECURITY DEFINER | Redemption happens without an institution context (code is the only routing hint) | Narrow `guardian_redeem_student_code` function |
| One `guardian_links` row per invite | Simpler | Duplicate pending invites on re-upload | Partial unique index + reuse/refresh pending invite |
| Binary XLSX stored as text | No parser dependency | Fragile | `exceljs` first sheet with per-row validation; unit tests cover numeric roll/phone cells and fake xlsx content |
| Send SMS synchronously in the request | Immediate feedback | No gateway yet, blocks request, no retry | Invite rows + BullMQ `io` job; SMS delivery provider is a Phase 8 follow-up |

## Consequences

- **Positive:** complete tenant bootstrap → switch → onboarding → guardian linking loop
  verified end-to-end against real Postgres (RLS app role), Redis and the BullMQ worker;
  idempotent CSV/XLSX onboarding with downloadable error reports; no plaintext codes/tokens
  stored; role/permission scopes are resolved from the database at switch time.
- **Deliberate gaps / follow-ups:**
  - Coarse `@InstitutionRoles` authorization is temporary until Step 4's permission/ABAC
    guard and cache land; fine-grained checks such as "teacher can only generate link codes
    for students in their sections" arrive with `PolicyService`.
  - Onboarding creates account shells without credentials; distributing sign-in details
    (invite email/SMS or Google) is not implemented yet.
  - SMS/email delivery for guardian invites remains a stub (`devCode`/`devInvites` only
    outside production), matching the OTP provider gap.
  - Onboarded students get a `students`-style shell with name only; date of birth, guardian
    consent for under-18s and profile completion are Step 5 (privacy) scope.
  - CSV formula-injection escaping is limited to standard RFC 4180 quoting; the report is
    an internal staff download.
  - No job cancellation/retry endpoint; failed jobs (e.g. Redis loss between upload and
    processing) require a re-upload, which is safe because processing is idempotent.
  - `users_update_self` DB policy still allows privilege columns; no profile update
    endpoint exists and onboarding inserts user rows with a server-side whitelist only.
  - `student_link_codes` are unique per student (one active code at a time); codes do not
    record multi-use limits beyond the active-link upsert.

## Verification

- `pnpm build`, `pnpm typecheck`, `pnpm test` — server unit tests include parser
  (CSV quoting/BOM/header aliases/xlsx/numeric cells/fake xlsx), onboarding queue Redis
  option parsing, institutions service (slug/branch/role seeding/2FA), guardian service
  (code format/hash, invite state machine), Google role policy, crypto helpers.
- `pnpm db:verify-rls` → **22 checks** (added `student_link_codes` isolation and cross-tenant
  insert rejection).
- `pnpm auth:verify` → **41 checks** (unchanged, re-run against Step 3 auth changes).
- `pnpm --filter @learnloop/server build && pnpm institutions:verify` → **89 checks**,
  covering: unscoped token rejection, institution bootstrap/branch/role seeding and 409
  collisions, switch-institution claims (`inst`/`role`/`scopes`), refresh preserving the
  active institution, `require_admin_2fa` enforcement and recovery, multi-institution
  isolation and switching, CSV upload → BullMQ `io` job → accounts/enrollments/invites,
  progress, error report CSV, idempotent re-upload, `.xlsx` upload, cross-tenant job 404s,
  role restrictions (student/parent), link-code generate/rotate/redeem and hashing at rest,
  many-to-many guardian↔child links and child switcher, SMS invite create/accept/mismatch/
  duplicate/wrong-code paths.
- Migrations applied: `0000`–`0007`.

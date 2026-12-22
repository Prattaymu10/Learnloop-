# ADR-0003: Row-Level Security baseline, request DB context and auth tables

- **Status:** accepted
- **Date:** 2026-12-23
- **Spec reference:** LearnLoop §2.1 (multi-tenancy), §3.3 rule 6 (RLS on every tenant table), FR-1.10, Phase 1 Step 1

## Context

Phase 1 Step 1 is the security seam every later module depends on. Until now the API connected
to Postgres as the Compose owner/superuser (`learnloop`) and no table had Row-Level Security,
so a missing `where institution_id = ...` clause would silently leak cross-tenant data.

We need:
1. a runtime database role that cannot bypass RLS;
2. policies on every existing and future tenant table that fail closed when no tenant context
   is set;
3. a request-scoped way to carry `userId`, `institutionId` and `correlationId` into
   transactional queries;
4. readiness checks that cover Postgres **and** Redis;
5. the authentication tables used by the following steps (refresh tokens, OTP codes, TOTP
   secrets, guardian invites).

## Decision

### 1. Two database identities

| Env var | Role | Used by | RLS |
| --- | --- | --- | --- |
| `DATABASE_URL` | `learnloop_app` (LOGIN, NOSUPERUSER, NOBYPASSRLS) | API / worker / scheduler runtime | enforced |
| `DATABASE_ADMIN_URL` | `learnloop` (Compose superuser / table owner) | migrations, seeds, admin scripts, `drizzle-kit` only | bypassed |

`packages/db/src/config.ts` exposes `databaseUrl()` (runtime) and `adminDatabaseUrl()`
(migrations/seeds). `migrate.ts`, `seed.ts` and `drizzle.config.ts` use the admin URL; the Nest
`DatabaseModule` and `verify-rls.ts` use the app URL. The API process never receives the admin
URL.

Migration `0003_rls_and_app_role.sql` creates `learnloop_app` idempotently **without a
password** (amended during Step 2 hardening so no credential is stored in a migration),
grants `CONNECT`, `USAGE` on `public`, DML on all tables + `USAGE, SELECT` on sequences,
and sets `ALTER DEFAULT PRIVILEGES` so tables added by later migrations are granted
automatically. `pnpm db:migrate` then provisions the password from `APP_DB_PASSWORD`
(local dev default in `.env.example`; production must provide a strong secret and the
default is refused when `NODE_ENV=production`). See ADR-0004.

### 2. Fail-closed policies

Helper functions read transaction-local GUCs and return `NULL` when unset/empty:

```sql
public.current_institution_id() -> NULLIF(current_setting('app.institution_id', true), '')::uuid
public.current_user_id()        -> NULLIF(current_setting('app.user_id', true), '')::uuid
```

All policies target `learnloop_app` and compare against the helper:

| Table(s) | Policy |
| --- | --- |
| `branches`, `roles`, `memberships`, `guardian_links`, `academic_sessions`, `calendar_days`, `courses`, `sections`, `section_staff`, `enrollments`, `guardian_invites` | `institution_id = current_institution_id()` for `USING` and `WITH CHECK` |
| `institutions` | `id = current_institution_id()` — the tenant root is its own id |
| `role_permissions` | `EXISTS` role with the same `role_id` belonging to the active institution |
| `permissions` | `SELECT` only (`USING (true)`) — global read-only catalogue |
| `users` | `SELECT` self (`id = current_user_id()`) **or** sharing the active institution via `memberships`; `INSERT`/`UPDATE` only self (`id = current_user_id()`) |
| `refresh_tokens`, `totp_secrets` | `user_id = current_user_id()` |
| `otp_codes` | RLS enabled, **no policy** — the app role has no direct access; pre-auth OTP operations will go through narrow `SECURITY DEFINER` functions (`auth_create_otp` / `auth_verify_otp`) added in Step 2 |

Migration `0004_rls_force_owner.sql` adds `FORCE ROW LEVEL SECURITY` to every table above so
even a non-superuser table owner is subject to its policies. Locally the owner is the Compose
superuser, which still bypasses RLS (required for migrations/seeds). Policies are attached only
to `learnloop_app`, so if a deployment ever runs migrations as a non-superuser owner, admin
scripts must use a superuser/BYPASSRLS role — never the runtime role.

Because policies are permissive and combined with `OR`, a row is visible only when a policy
explicitly allows it. With no GUC set every helper is `NULL` and comparisons are unknown →
zero rows.

### 3. Runtime context and `DatabaseService`

- `AppContextModule` wraps `nestjs-cls` globally: accepts a safe incoming `x-correlation-id`
  (`[A-Za-z0-9._:-]{8,128}`) or generates a UUID, stores it in `AppContextStore`, and echoes it
  on every response. `userId` / `institutionId` slots are reserved for the auth guards added in
  Step 2/3 — they are **never** read from client headers.
- `DatabaseService` (`@learnloop/db` handle, pool as `learnloop_app`, max 10, 2 s connect
  timeout) exposes `transaction()` (uses CLS institution + user), `withTenant(institutionId)`
  and `withUser(userId)`. Every call opens a Drizzle transaction, runs
  `set_config('app.institution_id', ..., true)` and `set_config('app.user_id', ..., true)`
  (transaction-local — cannot leak across pooled connections), then runs the callback.
- `HealthController.ready` pings Postgres (`select 1`) and Redis (`PING`) in parallel and
  returns `200` or `503` with `checks.postgres` / `checks.redis`.

### 4. Auth tables (migration `0002_auth_tables.sql`)

| Table | Key columns | RLS |
| --- | --- | --- |
| `refresh_tokens` | `token_hash` unique, `family_id`, `expires_at`, `rotated_at`, `revoked_at`, `replaced_by_id`, `user_agent`, `ip` | user isolation |
| `otp_codes` | `phone`, `purpose` (`login` \| `guardian_link`), `code_hash`, `expires_at`, `attempts`, `max_attempts` (5), `consumed_at`, `request_ip` | no direct access; SECURITY DEFINER in Step 2 |
| `totp_secrets` | `secret_enc` (AES-256-GCM ciphertext), `confirmed_at`, `user_id` unique | user isolation |
| `guardian_invites` | `institution_id`, `student_user_id`, `guardian_phone`, `code_hash` unique, `expires_at`, `accepted_at`, `accepted_by_user_id`, `created_by_user_id` | tenant isolation |

Only hashes/ciphertexts are stored; plaintext tokens, OTP codes, TOTP secrets and invite codes
never touch the database.

## Alternatives considered

| Option | Pros | Cons | Why not |
| --- | --- | --- | --- |
| Enforce tenant scoping only in the service layer | Simple, one connection role | One forgotten `WHERE` leaks another tenant; fails FR-1.10 | Rejected by spec |
| Use Postgres `SET ROLE` per query | No second password | Still needs role + policies; harder with pooled connections | `set_config` GUCs are simpler and transaction-local |
| Session-level GUCs | Fewer statements | Leaks across pooled connections if not reset | Transaction-local `set_config(..., true)` is safe by construction |
| Supabase/PostgREST style JWT claims in GUCs | No DB round trip | Claims can go stale within 15 min; policy logic duplicated in SQL | Step 4 will cache resolved permissions in Redis; GUCs carry only ids |

## Consequences

- Positive: every tenant query fails closed; verified by 18 integration checks; readiness
  covers both dependencies; auth schema is in place ahead of the auth flows.
- Negative / trade-offs:
  - Pre-auth queries cannot see `users`/`otp_codes` directly and must use SECURITY DEFINER
    functions (to be added in Step 2 along with login/signup).
  - `users_update_self` allows updating any column of one's own row at the DB level; the API
    must never pass `is_platform_admin` from user input (write DTO whitelist in Step 2).
  - `learnloop_app`'s password is provisioned by `pnpm db:migrate` from `APP_DB_PASSWORD`
    (local dev default only; production guard refuses it).
  - Worker and scheduler entry points do not import `AppContextModule` yet; they will get a
    job-scoped context when queues/jobs are introduced (Phase 3/4/8).

## Verification

- `pnpm db:migrate` → `Migrations applied.` (migrations 0000–0004)
- `pnpm db:verify-rls` → `RLS verification passed (18 checks).`:
  no context → 0 rows; tenant A sees only A; tenant B sees only B; cross-tenant INSERT rejected
  with SQLSTATE `42501`; cross-tenant UPDATE affects 0 rows; user-only context sees only self;
  `permissions` readable but not writable; direct `otp_codes` INSERT rejected.
- `psql`: 18/18 tables show `relrowsecurity = true` and `relforcerowsecurity = true`.
- API: `GET /api/v1/health/ready` → `200 {"checks":{"postgres":"ok","redis":"ok"}}`,
  response carries `x-correlation-id` (UUID by default, echoed when valid); `/docs` → 200.
- `pnpm build`, `pnpm typecheck`, `pnpm test` all green.

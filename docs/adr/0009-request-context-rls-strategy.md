# ADR-0009: Request context and Row-Level Security execution strategy

- **Status:** accepted
- **Date:** 2026-12-23
- **Spec reference:** LearnLoop FR-1.10, §3.3 rule 6, §14 (security), Phase 1 Step 7
- **Related:** ADR-0003 (RLS baseline and auth tables), ADR-0006 (permissions and ABAC), ADR-0007 (operator access and privacy)

## Context

LearnLoop is a multi-tenant platform where a single API pool serves every institution, every
institution role, anonymous auth flows, background workers and platform-admin support sessions.
Phase 1 established the implementation pieces incrementally:

- migration `0003` created the runtime role `learnloop_app` and fail-closed RLS policies;
- migration `0004` added `FORCE ROW LEVEL SECURITY` on tenant/auth tables;
- `AppContextModule` stores a per-request context in `nestjs-cls`;
- `DatabaseService` sets transaction-local GUCs before running a Drizzle transaction;
- `PermissionsGuard` and `JwtAuthGuard` bind identity from verified JWTs, never from request
  headers;
- `PolicyService` and the SQL visibility fragments add role/relationship/time rules on top of
  tenant isolation;
- Step 5 added append-only `audit_logs` and audited impersonation sessions with their own RLS
  boundaries.

Step 7 makes the context and RLS contract explicit, proves it end to end, and adds the first
report-card read endpoint so the acceptance rules (404 for a parent probing another student,
unpublished grades hidden from students/parents) are exercised through the real HTTP stack
rather than only through unit-level visibility fragments.

## Decision

### 1. Request context (`nestjs-cls`)

- `AppContextModule` is a global `ClsModule.forRoot` middleware. It stores
  `AppContextStore = { correlationId, userId?, institutionId? }` in Node's
  `AsyncLocalStorage`, so every awaited call in the request inherits the same context without
  passing tenant ids through service signatures.
- `correlationId` reuses an incoming `x-correlation-id` only when it matches
  `^[A-Za-z0-9._:-]{8,128}$`; otherwise a UUID is generated. The id is stored in CLS, echoed
  on every response header and included in problem+json error bodies (`instance`,
  `correlationId`). It is a tracing identifier only and never an authorization input.
- `userId` and `institutionId` are written **only** by authentication guards after JWT
  verification (and active-session validation) or explicit service code for non-HTTP flows.
  Client-supplied headers such as `x-institution-id` or `x-user-id` are ignored.
- When an impersonation token is used, the token's `sub` is the target user, so `userId`,
  RLS and ABAC evaluate as the impersonated user. The real operator and session id stay in JWT
  claims (`impersonator.sub`, `isid`) and are used for audit/revocation only.

### 2. Guard ordering and context binding

- `PermissionsGuard` is registered once as `APP_GUARD`. Nest runs global guards before route
  guards, so for `@RequirePermission` routes it verifies the bearer token itself when
  `req.user` is not populated yet, runs `SessionValidatorService` (impersonation revocation,
  admin demotion, unconsented minors), binds `userId`/`institutionId` into CLS, resolves the
  caller's `PolicySubject` from the Redis-backed `PermissionsService`, and evaluates any
  resource-scoped policy before the route handler runs.
- `JwtAuthGuard` re-verifies the access token on authenticated routes and keeps the CLS
  identity current. `InstitutionGuard` requires the `inst` and `role` claims for
  institution-scoped routes and returns `403 institution_required` otherwise.
- Routes with neither guard have no identity in CLS. If such a route touches a tenant table,
  the RLS GUCs are unset and the query returns zero rows (fail closed), not the full table.

### 3. Database execution and GUC lifecycle

- The API/worker pool connects with `DATABASE_URL` as `learnloop_app`, a login role created
  with `NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`. The migration/seed/verification
  connection uses `DATABASE_ADMIN_URL` (table owner) only for schema changes, seed data and
  cleanup. Runtime code must never fall back to the admin URL.
- `DatabaseService` wraps every tenant/user query in a Drizzle transaction and starts it with:
  ```sql
  select set_config('app.institution_id', $1, true),
         set_config('app.user_id', $2, true)
  ```
  The third argument (`is_local = true`) makes the GUC transaction-local. It is cleared on
  commit/rollback, so pooled connections cannot leak one tenant's context into the next
  request. Unsupplied values are stored as `''`; SQL helpers turn empty strings into `NULL`.
- Service entry points:
  - `transaction()` uses the request CLS `institutionId` + `userId`;
  - `withTenant(institutionId)` sets an explicit tenant and the CLS user;
  - `withUser(userId)` sets an explicit user and the CLS institution (pre-tenant flows such as
    signup/profile/refresh tokens);
  - `withContext(institutionId, userId)` sets both explicitly for bootstrap flows, guardian
    linking and BullMQ workers that have no CLS request.
- RLS helpers `public.current_institution_id()` and `public.current_user_id()` read the GUCs
  and return `NULL` when unset or empty. A missing context can therefore only make policies
  match nothing; it can never broaden access.

### 4. RLS policy strategy

- All tenant and user-owned tables have `ENABLE` + `FORCE ROW LEVEL SECURITY`, with policies
  targeting `learnloop_app`:
  - tenant tables: `USING / WITH CHECK institution_id = current_institution_id()`;
  - `users`: select self or members of the active institution; insert/update self;
  - `refresh_tokens` / `totp_secrets`: rows belong to `current_user_id()`;
  - `otp_codes`: no direct policy for the app role; only narrow `SECURITY DEFINER` auth
    functions perform pre-auth operations;
  - `permissions`: readable global catalogue, app role cannot update it;
  - `audit_logs`: select active tenant or involved identity, insert active tenant or
    self-authored platform event, and `UPDATE`/`DELETE` privileges are revoked from
    `learnloop_app` (append-only).
- New tables created by later migrations inherit DML grants through `ALTER DEFAULT PRIVILEGES`
  but must add their own RLS policy in the same migration; verification scripts check every
  table without context.
- RLS is the **tenant-isolation baseline** only. Role permissions and fine-grained ABAC are
  enforced above it by `PermissionsGuard`, `PolicyService`, and the SQL fragments
  `visibleSectionsWhere` / `visibleGradesWhere`. All three layers use the same trusted
  subject (`sub`/`inst` claims and active membership).

### 5. Report-card acceptance seam

- `GET /api/v1/grades/report-cards/:studentUserId` is a minimal Phase 1 read model:
  - permissions: `@RequirePermission('grade:view')` (grant-level check, 403 if missing) plus
    `JwtAuthGuard` and `InstitutionGuard`;
  - query: runs in `DatabaseService.withContext(institutionId, userId, ...)` selecting grades
    for the target student filtered by `visibleGradesWhere(subject, now)` inside SQL, so
    relationship, branch scope and publication time are applied before rows leave Postgres;
  - response: `200` with the visible grades, or `404 report_card_not_found` when the target is
    malformed, unknown, not related to the caller, unpublished, or outside the caller's
    section/branch scope. A parent guessing another student's id therefore sees the same 404
    as a random UUID, avoiding existence oracle leaks;
  - staff scopes (`all`, `own_sections`, `assigned`) can still read drafts in their sections;
    students (`own_published`) and parents (`child_published`) only see grades with
    `published_at is not null and published_at <= now()`, and receive 404 when no grade is
    visible (including when all grades are unpublished).
- Full assignment/exam/report-card generation and PDF export remain Phase 4/5/8 work; this
  endpoint exists to prove the authorization path now.

### 6. Background and non-HTTP contexts

- BullMQ workers and scripts must call `withContext`/`withTenant` with ids from trusted job
  payloads or bootstrap arguments; there is no ambient CLS fallback in a worker. Job payloads
  are treated as tenant-scoped data and the worker's own `withContext` call sets the RLS
  context for the job.
- Future socket handlers (Phase 6) must derive the user/institution at handshake from the
  verified JWT and bind it to the socket's context; event payloads never supply tenant ids.
- Platform-admin operations (impersonation start/end, session lookup) run with explicit admin
  or platform context as implemented in Step 5, and audits record both identities.

### 7. Verification strategy

- Unit tests:
  - `packages/shared/src/permissions.test.ts`: explicit 8-role x 16-permission matrix
    (128 asserted cells) plus the reviewed expected table, so any default grant change fails
    loudly;
  - `apps/server/src/permissions/policy.rules.test.ts`: every scope, branch gate, target,
    publication date and exam-window edge (54 tests);
  - `packages/db/src/visibility.test.ts`: SQL fragment behavior per scope (9 tests).
- Integration suites against real Postgres as `learnloop_app` + real Redis + in-process Nest:
  - `pnpm db:verify-rls` (22 checks): no context zero rows, tenant isolation, cross-tenant
    write rejection, self visibility, global catalogue/OTP protections;
  - `pnpm permissions:verify` (64 checks): guard matrix, Redis cache/invalidation, PolicyService
    fact loading with DB fixtures including inactive enrollment, branch scope via
    `studentUserId`, tutor lock before/at/after exam window, revoked guardian links, invalid
    `now`, unknown scopes, SQL fragments under RLS;
  - `pnpm acceptance:verify` (711 checks): table-driven Phase 1 endpoint x role matrix
    (anonymous, platform admin, owner, admin, branch-scoped admin, teacher, TA, two students,
    parent, accountant) plus time-condition tables for report cards, parent-guess 404,
    unpublished-grade 404 for students/parents, staff draft visibility, RFC 9457 shape, and
    no-context/wrong-tenant/tenant-context RLS counts across every tenant/auth table.

## Alternatives considered

| Option | Pros | Cons | Why not |
| --- | --- | --- | --- |
| `SET app.institution_id = ...` session-level GUC | Simple | Leaks across pooled connections when a request forgets to reset or crashes mid-transaction; cross-tenant data exposure | Transaction-local `set_config(..., true)` inside every transaction |
| Connect the API as the table owner / `BYPASSRLS` role | No policy friction | One missing `where` clause exposes all tenants; admin credentials in runtime process | `learnloop_app` `NOBYPASSRLS`; admin URL only for migrations/verification |
| Application-level tenant filters only | Easy to inspect | Forgetting one query leaks; no defense in depth | RLS baseline plus explicit SQL filters and ABAC |
| Trust `x-institution-id` / `x-user-id` headers | No guard coupling | Client can spoof tenant/identity | Identity only from verified JWT/CLS; headers ignored |
| Return `403` for another student's report card | Distinguishes permission from existence | Reveals whether the student/report id exists; parent can enumerate | Return `404 report_card_not_found` for invisible/unpublished/unknown targets |
| Use `SECURITY DEFINER` wrappers for all reads | Policies not needed per table | Hard to audit, easier to create cross-tenant reads | Direct RLS tables; definer only for narrow pre-auth/guardian functions |

## Consequences

- **Positive:** tenant isolation is fail-closed at the database layer even if a service forgets
  a filter; request identity comes from verified tokens and is consistently available in CLS,
  guards, PolicyService and SQL fragments; impersonation works without privilege leakage;
  acceptance tests exercise the same runtime role and database policies as production.
- **Trade-offs:** every tenant-scoped query must run inside a `DatabaseService` transaction
  (direct pool queries bypass GUCs and see zero rows); each query costs an extra
  `set_config` round-trip within the transaction; policies must be added for every new table;
  cross-tenant admin/operator queries need the admin connection or explicit platform context.
- **Follow-ups:**
  - Phase 2 object storage and upload tables must add RLS policies and verification rows;
  - Phase 3 background media workers must always pass trusted `institutionId`/`userId` into
    `DatabaseService.withContext`;
  - Phase 4+ grade/exam endpoints should reuse `visibleGradesWhere` and the report-card 404
    contract (or extend the policy resource resolver when a real report-card resource exists);
  - Phase 6 sockets must bind handshake identity into the same context and be covered by an
    equivalent endpoint/socket authorization matrix;
  - RLS policy coverage should be added to CI as a required check whenever a migration adds a
    table.

## Verification

- `pnpm build`, `pnpm typecheck`, `pnpm test`: all workspaces green.
- Unit tests: **274 tests** (125 server in 15 files + 140 shared + 9 db visibility).
- `pnpm db:verify-rls` -> 22 checks.
- `pnpm auth:verify` -> 41 checks.
- `pnpm institutions:verify` -> 89 checks.
- `pnpm permissions:verify` -> 64 checks.
- `pnpm privacy:verify` -> 54 checks.
- `pnpm acceptance:verify` -> 711 checks (Phase 1 endpoint x role matrix, report-card
  time/publication conditions, parent-guess 404, unpublished visibility, RFC 9457 error shape,
  and RLS zero-row checks across every tenant/auth table).

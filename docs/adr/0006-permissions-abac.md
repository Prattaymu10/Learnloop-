# ADR-0006: Permission guard, Redis permission cache and ABAC policy engine

- **Status:** accepted
- **Date:** 2026-12-23
- **Spec reference:** LearnLoop FR-1.7–1.10, §2.2 (roles/permissions), §14 (security), Phase 1 Step 4

## Context

Step 3 introduced institutions, institution switching and seeded per-institution roles
(`roles` / `role_permissions`). Endpoints were protected by a coarse
`@InstitutionRoles('owner', 'admin')` check against the access-token `role` claim, and list
queries returned every row in the tenant. FR-1.7–1.10 require:

- a declarative `@RequirePermission('submission:grade')` decorator and a **global guard**
  that resolves the caller's effective permissions (not just the role name);
- a Redis cache of resolved permissions per `(user, institution)` with pub/sub
  invalidation when role grants or memberships change;
- a `PolicyService.can(user, action, resource, now)` / `evaluate(...)` that decides
  fine-grained ABAC rules from relationships and time:
  section/TA assignment (`section_staff`), active enrollment (`enrollments`), active guardian
  links (`guardian_links`), membership branch scope, grade publication time, exam window
  and the "tutor is locked while an exam is active" rule;
- reusable Drizzle WHERE fragments `visibleSectionsWhere(user)` and
  `visibleGradesWhere(user, now)` so list endpoints filter **inside SQL** (FR-1.9);
- RLS (`SET LOCAL app.institution_id`, non-superuser app role, fail-closed policies) stays
  the tenant-isolation baseline underneath all of this (FR-1.10, ADR-0003).

## Decision

### 1. Permission decorator + global guard (FR-1.7)

- `@RequirePermission(permission, { resource?, detail? })` attaches metadata read by
  `PermissionsGuard`, registered once as `APP_GUARD` from `@Global() PermissionsModule`.
- Because Nest executes global guards **before** route guards, `PermissionsGuard` verifies
  the bearer token itself when `req.user` is not set yet (via `TokenService`) and binds
  `userId`/`institutionId` into CLS so `DatabaseService.withContext` and RLS work even
  before `JwtAuthGuard` runs. `JwtAuthGuard` later re-verifies the same token and keeps
  setting the request user/CLS.
- Guard checks, in order:
  1. token present and valid -> 401 problem+json;
  2. `inst`/`role` claims present -> 403 `institution_required`;
  3. active membership resolves to a `PolicySubject` -> else 403 `permission_denied`;
  4. permission key exists in `subject.scopes` -> else 403 `permission_denied`;
  5. when `options.resource(req)` is provided, `PolicyService.evaluate(subject,
     permission, resource, now)` must allow -> else 403 `permission_denied`.
- Step 3 endpoints now use the new guard:
  - `PATCH /institutions/current`, `POST /institutions/current/branches` ->
    `course:manage` with `{ type: 'institution' }` so section-scoped grants fail closed;
  - `GET /institutions/current/members` and all onboarding endpoints -> `user:invite`
    with `{ type: 'institution' }`;
  - `POST /guardians/invites` -> `user:invite` with resource built from
    `req.body.studentUserId` (`{ type: 'student', studentUserId }`, otherwise institution);
    `GET /guardians/links` -> `user:invite` grant-level check;
  - `POST /guardians/link-code` stays grant-free under the global guard and performs the
    ABAC check in `GuardiansService.createLinkCode`: a student may generate their own code;
    any other target requires `PolicyService.evaluate(subject, 'user:invite',
    { type: 'student', studentUserId: target }, now)` to allow (owner/admin or teacher of
    the student's section, respecting branch scope).
- The legacy `@InstitutionRoles` decorator was removed; `InstitutionGuard` now only asserts
  that the token is institution-scoped (`inst` + `role`) and is still used on
  institution-scoped routes for a clear `institution_required` error.

### 2. Redis permission cache with pub/sub invalidation

Two Redis entries keep invalidation precise:

| Key | Value | TTL |
| --- | --- | --- |
| `learnloop:perm:sub:{institutionId}:{userId}` | `{ roleId, role, branchScope }` | 300 s |
| `learnloop:perm:scope:{institutionId}:{roleId}` | `{ scopes: Record<permissionKey, AccessScope> }` | 300 s |

- `PermissionsService.getSubject(userId, institutionId)` reads both entries; misses are
  loaded from Postgres through `DatabaseService.withContext` (RLS enforced) and written
  back with `EX 300`. Inactive/missing membership resolves to `null`.
- `invalidateSubject(userId, institutionId)`, `invalidateRole(institutionId, roleId)` and
  `invalidateInstitution(institutionId)` delete the relevant key(s) and publish a JSON
  message on `learnloop:permissions:invalidate`. Every API instance keeps a dedicated
  duplicated Redis subscriber (`onModuleInit`) that applies subject/scopes/institution
  invalidations locally, so a role permission edit in one process clears caches in all
  replicas.
- Redis failures are logged at debug level and treated as cache misses: the database
  remains the source of truth. The cache can only make checks stale for at most the TTL or
  until invalidation; it never fails open to grant a missing permission.

### 3. `PolicyService.can(user, action, resource, now)` (FR-1.8)

- `PolicySubject` = `{ userId, institutionId, role, scopes, branchScope }` from
  `@learnloop/shared`'s `AccessSubject` shape. `PolicyAction` is a permission key;
  `PolicyResource` is a discriminated union (`institution`, `section`, `student`, `grade`,
  `exam`, `tutor`, `attendance`, `fee`, ...).
- `evaluatePolicy(...)` in `policy.rules.ts` is a pure function covering all 12 spec access
  scopes, table-tested without a database:

| Scope | Rule |
| --- | --- |
| `all` | allow (within branch scope) |
| `own_sections` | resource has `sectionId` and caller is `section_staff.role = 'teacher'` |
| `assigned` | resource has `sectionId` and caller is `section_staff.role = 'ta'` |
| `enrolled` | caller is the target student and has an active enrollment in the section |
| `enrolled_in_window` | enrolled + `now` in `[opensAt, closesAt)` (half-open window) |
| `enrolled_not_in_exam` | enrolled + no active exam in the caller's enrolled sections (`starts_at <= now < ends_at`) else `tutor_locked_exam` |
| `own` | target is the caller; grade context additionally requires publication at `<= now` |
| `own_published` | target is the caller and `publishedAt` is non-null and `<= now` |
| `self_qr` | target is the caller and active enrollment in the section |
| `students_own_sections` | target is a student actively enrolled in a section the caller teaches (branch-filtered) |
| `child` | target has an active `guardian_links` row for the caller; grade context requires publication |
| `child_published` | active guardian link + published grade at `<= now` |
| unknown scope | deny `unknown_scope` |

- Branch scope is checked for every action before the scope rules: a `branchId` on the
  resource, or the branch of `resource.sectionId`, or (for student resources without a
  section) an active enrollment in a section within `branchScope`. `branchScope === null`
  means institution-wide. Deny reasons are explicit (`permission_missing`, `branch_scope`,
  `invalid_resource`, `section_not_assigned`, `not_enrolled`, `exam_window_closed`,
  `tutor_locked_exam`, `not_published`, `self_only`, `guardian_link_missing`,
  `unknown_scope`).
- `PolicyService` loads only the facts the scope needs, each in
  `DatabaseService.withContext(institutionId, userId, ...)` so RLS applies.

### 4. Reusable SQL visibility fragments (FR-1.9)

`@learnloop/db` exports `visibleSectionsWhere(user)` and `visibleGradesWhere(user, now)` as
Drizzle `SQL` conditions to combine with `and(eq(table.institutionId, ...), fragment)`:

- `visibleSectionsWhere`: `content:view` scope -> `all` / `own_sections` (teacher) /
  `assigned` (TA) / `enrolled` / `child` (active guardian link) SQL `EXISTS` predicates,
  fail-closed `false` otherwise; branch scope filters `sections.branch_id`.
- `visibleGradesWhere`: `grade:view` scope -> staff scopes see drafts in their sections;
  `own`/`own_published` see only the caller's grades with
  `published_at is not null and published_at <= now`; `child`/`child_published` see only
  actively linked children's published grades; branch scope applied via an `EXISTS` on the
  grade's section; fail-closed otherwise. Throws on an invalid `Date`.
- These fragments are used for list queries and `PolicyService` decisions share the same
  `AccessSubject` vocabulary; RLS still enforces tenant isolation underneath.

### 5. Minimal assessment schema (migration `0008_assessment_abac`)

Step 4's time rules and visibility fragments need tables to query even though exam/grade
product endpoints arrive in Phases 4/5/7:

- `sections.branch_id` (nullable FK -> `branches`) so section and grade visibility can
  apply branch scope.
- `exams` (`institution_id`, `section_id`, `title`, `starts_at`, `ends_at`,
  `created_by_user_id`, timestamps) for exam window and active-exam tutor lock rules.
- `grades` (`institution_id`, `section_id`, `student_user_id`, `title`, `score`,
  `max_score`, `version`, `published_at`, `created_by_user_id`, timestamps) for the
  publication rule.
- Both new tables get the standard `ENABLE` + `FORCE ROW LEVEL SECURITY`, tenant policy
  `TO learnloop_app` using `current_institution_id()`, and `GRANT` to the app role.

## Alternatives considered

| Option | Pros | Cons | Why not |
| --- | --- | --- | --- |
| Check only the token's `scopes` claim in the guard | No Redis/DB lookup per request | Tokens live 15 minutes; revoked grants keep working; no branch/policy evaluation | Cache resolved permissions server-side, keyed by `(user, institution)`, with pub/sub invalidation |
| Cache a single blob per user+institution | Simpler keys | Role grant change invalidates every user in the role | Two-level key (subject + role scopes) makes role edits cheap |
| Reject requests when Redis is down | Strict | Availability collapses with a cache outage | Fall back to Postgres (fail-safe, never fail-open) |
| Evaluate ABAC in JS after fetching a tenant's rows | Easy to write | Leaks/over-fetches rows, breaks pagination and counts, easy to forget | SQL fragments in `WHERE` clauses (FR-1.9) |
| Skip new exam/grade tables until Phase 4/5 | Less schema churn | Time rules and fragments would be untestable end-to-end | Add minimal tables + RLS now; product endpoints come later |
| Keep role-name checks alongside permissions | Familiar | Two authorization systems drift | Remove `@InstitutionRoles`; authority is the permission matrix + ABAC |

## Consequences

- **Positive:** authorization is declarative and data-driven (`@RequirePermission`);
  permission resolution is cached per user/institution and invalidated across instances via
  pub/sub; all 12 access scopes, relationship rules and time rules are evaluated by pure
  table-tested code; list visibility is a composable SQL predicate; RLS remains the
  fail-closed tenant boundary. Existing Step 3 endpoints switched from role names to
  permission + policy checks without breaking the 89-check flow (denials now report
  `permission_denied`).
- **Deliberate gaps / follow-ups:**
  - ~~No grade/exam/report-card product endpoints yet; Step 7's "parent guessing another
    student's report-card gets 404" and email-grade flows will be verified when those
    endpoints exist (the visibility fragments/policy rules already fail closed for
    unpublished/unguarded grades).~~ **Resolved in Step 7:** the minimal
    `GET /grades/report-cards/:studentUserId` read endpoint now routes through
    `@RequirePermission('grade:view')` and `visibleGradesWhere`, returns
    `404 report_card_not_found` for invisible/unpublished targets, and is covered by
    `pnpm acceptance:verify`; see ADR-0009. Full report-card generation/PDF/email flows
    remain with the later grading phases.
  - `GET /guardians/links` uses a grant-level `user:invite` check; per-link row filtering
    for teachers is not implemented yet (the endpoint lists institution links for
    owner/admin/teacher).
  - `PermissionsGuard` rejects requests carrying a stale token whose CLS context was bound
    by an earlier handler only per request; no streaming/socket guard yet (Phase 6).
  - Cache invalidation must be called by future role/membership mutation endpoints
    (`invalidateRole` / `invalidateSubject` / `invalidateInstitution`); there is no DB
    trigger publishing invalidation events yet, so direct admin SQL edits rely on the
    300 s TTL unless the service method is called.
  - Super-admin impersonation, rate limits and minors' privacy (Step 5) are still separate.

## Verification

- `pnpm build`, `pnpm typecheck` — all workspaces green.
- `pnpm test` — **88 tests** across server and db packages, including:
  - `apps/server/src/permissions/policy.rules.test.ts` (24 tests): table-driven coverage
    of all 12 scopes, branch gating, exam window boundaries, tutor lock, publication time,
    self/child/teacher-section boundaries;
  - `packages/db/src/visibility.test.ts` (9 tests): SQL compilation of both fragments per
    scope, branch scope, publication `now`, invalid date and fail-closed unknown scopes.
- `pnpm db:migrate` — migrations `0000`–`0008` applied.
- `pnpm db:verify-rls` -> **22 checks** unchanged.
- `pnpm auth:verify` -> **41 checks** unchanged.
- `pnpm institutions:verify` -> **89 checks** unchanged (student onboarding / parent
  link-code denials now assert `permission_denied`).
- `pnpm build && pnpm permissions:verify` -> **57 checks** (real Postgres as
  `learnloop_app`, real Redis, in-process API), covering:
  - endpoint x role matrix through `@RequirePermission`: owner allowed; teacher denied
    institution settings/members/branches/onboarding but allowed guardian invite/link-code
    only for own-section students; TA denied settings/onboarding/link listing/link codes;
    student/parent/accountant/branch-scoped admin denied appropriately; missing token 401;
    unscoped token 403 `institution_required`;
  - Redis subject + role-scope cache keys with positive bounded TTL (<= 300 s), subject
    invalidation and repopulation, institution flush, direct role invalidation and pub/sub
    invalidation after `role_permissions` edits (stale-until-invalidated then denied, and
    restored);
  - `PolicyService.can/evaluate` with real fixtures for owner, teacher, TA, two students,
    parent (active + revoked link), accountant and branch-scoped admin: section/TA
    assignment, enrollment, exam window `[opensAt, closesAt)`, active exam tutor lock,
    own-published grades, child-published grades, branch scope on sections/grades/fees/
    institution resources, unknown membership -> null subject;
  - `visibleSectionsWhere` / `visibleGradesWhere` executed as the app role under RLS for
    every fixture role, including `now`-dependent publication filtering and drafts hidden
    from students/parents;
  - RLS fail-closed checks (no context / wrong tenant context sees 0 rows) on `exams` and
    `grades`.

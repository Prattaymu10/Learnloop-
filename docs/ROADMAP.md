# LearnLoop — Step-by-Step Roadmap

Derived from `LearnLoop.pdf` §16.1 (Roadmap), §15 (Chaos Acceptance Tests) and §17 (Mentor Notes).

**Working principles (from the mentor notes)**

1. Finish Phases 0–3 before touching exams — solid foundations first.
2. Build vertical slices: get **one lesson** fully working (uploaded → processed → playable →
   searchable) before polishing any single module.
3. Write an ADR for every hard decision: scheduler locking, socket catch-up, exam timer policy,
   sandbox design.
4. Every phase ends green: `pnpm build`, `pnpm typecheck`, `pnpm test`, plus the phase's
   acceptance checks.

---

## Phase 0 — Foundation (Week 1) — DONE

| Step | Deliverable | Status |
| --- | --- | --- |
| 0.1 | Monorepo: pnpm workspaces + Turborepo, root scripts, shared `tsconfig.base.json` | done |
| 0.2 | Docker Compose: postgres (pgvector/pg17), redis, minio + init, mailpit; profiles `docs` (Gotenberg), `scan` (ClamAV), `ai` (Ollama, Whisper), `rtc` (LiveKit), `observability` (Jaeger, Prometheus) | done |
| 0.3 | `@learnloop/db`: Drizzle config (`snake_case`), custom migration `0000_extensions` (vector, pg_trgm, pgcrypto), migration `0001_init_tenancy_academic` (14 tables), `createDb`/`withTenant`, migrate + seed scripts | done |
| 0.4 | `@learnloop/shared`: 16 permission keys, 8 system roles, scope-tagged matrix, tests | done |
| 0.5 | `@learnloop/server`: NestJS 12, three entry points (`main.api.ts`, `main.worker.ts`, `main.scheduler.ts`), Zod env validation, Helmet, CORS, cookies, Swagger, health probes | done |
| 0.6 | `@learnloop/web`: TanStack Start app consuming shared package (SSR verified) | done |
| 0.7 | `apps/sandbox-runner`: `/health` skeleton + security posture README | done |
| 0.8 | ADR template + ADR-0001 foundation decisions | done |

**Local stack verified (2026-12-23):** Docker Desktop with WSL 2 → `pnpm infra:up` (postgres, redis,
minio via `elestio/minio`, mailpit all healthy), `pnpm db:migrate` applied both migrations,
`pnpm db:seed` inserted 16 permissions. See `docs/adr/0002-minio-image.md`.

**Remaining housekeeping:** add CI (GitHub Actions running install → build → typecheck → test).

---

## Phase 1 — Auth, Multi-Tenancy, RBAC/ABAC (Weeks 2–3)

**Goal:** a user can sign up, join/switch institutions, and every endpoint is protected by
permission + ABAC checks backed by Postgres RLS.

1. **Database & RLS baseline** — DONE (2026-12-23, ADR-0003)
   - [x] Add `learnloop_app` non-superuser role and RLS policies on every tenant table using
     `current_setting('app.institution_id', true)`; force RLS on table owners.
   - [x] Wrap all request-scoped DB access in `withTenant()`; add Nest `DatabaseModule` + request
     context (`nestjs-cls`) that carries userId, institutionId, correlationId.
   - [x] Extend `/api/v1/health/ready` to ping Postgres and Redis.
   - [x] Add auth tables: `refresh_tokens` (hashed, family id, rotated/revoked), `otp_codes`
     (hashed, expires_at, attempts), `totp_secrets` (encrypted), `guardian_invites`.
   - Verified: `pnpm db:verify-rls` (18 checks), `/health/ready` → `{postgres: ok, redis: ok}`.
2. **Auth core (Module 1, FR-1.1–1.3)** — DONE (2026-12-23, ADR-0004)
   - [x] Email/password signup with Argon2id; phone OTP login (hashed, 5-min expiry, 5 attempts,
     rate-limited per phone + IP via Redis).
   - [x] 15-minute JWT access tokens (claims: sub, inst, role, scopes, impersonator?); rotating refresh
     tokens in httpOnly cookies with family-based reuse detection.
   - [x] Optional TOTP 2FA (AES-256-GCM encrypted secret); Google OIDC endpoints (503 until
     configured). `institutions.require_admin_2fa` added; enforcement of mandatory 2FA for
     Owner/Admin/Accountant + Google role restriction land with institution context in Step 3.
   - Verified: 31 server unit tests; `pnpm auth:verify` → 41 checks. SMS delivery gateway and
     email verification/password reset are follow-ups (OTP `devCode` is dev-only).
   - Public-repo hardening: role password provisioned from `APP_DB_PASSWORD` (not in migration);
     `validateEnv()` refuses placeholder/short secrets and dev `DATABASE_URL` in production.
3. **Institutions & onboarding (FR-1.4–1.6)** — DONE (2026-12-23, ADR-0005)
   - [x] Institution creation (owner bootstrap + default branch), branches, institution switching
     (active `inst`/`role`/`scopes` claims via token exchange; active institution persisted on
     the refresh token and re-evaluated on rotation).
   - [x] Seed system roles + permissions per institution from `@learnloop/shared` defaults.
   - [x] Mandatory admin 2FA: switch-institution and enabling `require_admin_2fa` enforce
     confirmed TOTP for owner/admin/accountant; refresh drops privileges when policy is violated.
     Google login restricted to staff/students (parents use phone OTP).
   - [x] Guardian linking by per-student link code (HMAC-stored) or SMS invite (hashed code,
     7-day TTL); many-to-many guardian↔child; child switcher for parents.
   - [x] Bulk CSV/Excel onboarding as a BullMQ `io` job: creates accounts, enrollments, guardian
     invites; idempotent on re-upload; downloadable per-row error report.
   - Verified: 55 server unit tests in 11 files; `pnpm db:verify-rls` → 22 checks;
     `pnpm auth:verify` → 41 checks; `pnpm institutions:verify` → 89 checks (API + real
     `WorkerModule`/BullMQ `io` worker, CSV and `.xlsx`). Migrations `0000`–`0007`.
     SMS/email delivery provider, credential distribution for onboarded students and the
     Step 4 permission/ABAC guard are follow-ups.
4. **Permissions & ABAC (FR-1.7–1.10)** — DONE (2026-12-23, ADR-0006)
   - [x] `@RequirePermission(permission, { resource?, detail? })` decorator + global
     `PermissionsGuard` (`APP_GUARD`), with token fallback, CLS binding, permission-key check
     and optional `PolicyService` evaluation for concrete resources. Step 3 controllers
     migrated off the removed `@InstitutionRoles`; `InstitutionGuard` now only enforces the
     institution claim.
   - [x] Redis two-level cache of resolved permissions per `(user, institution)` and per role
     (300 s TTL), pub/sub invalidation (`learnloop:permissions:invalidate`), DB fallback on
     Redis errors (fail-safe, never fail-open).
   - [x] `PolicyService.can(user, action, resource, now)` / `evaluate(...)` with pure
     `evaluatePolicy` rules covering all 12 scopes: section/TA assignment, enrollment,
     guardian links, branch scope, time rules (grade published, exam window
     `[opensAt, closesAt)`, tutor locked during active exam).
   - [x] Reusable Drizzle fragments `visibleSectionsWhere(user)` and
     `visibleGradesWhere(user, now)` in `@learnloop/db`; minimal `exams`/`grades` schema and
     `sections.branch_id` (migration `0008_assessment_abac`, RLS fail-closed).
   - Verified: 88 unit tests (79 server in 12 files + 9 db visibility tests);
     `pnpm db:verify-rls` → 22 checks; `pnpm auth:verify` → 41 checks;
     `pnpm institutions:verify` → 89 checks; `pnpm permissions:verify` → 57 checks
     (endpoint × role matrix, cache/invalidation via direct + pub/sub, PolicyService rules
     with DB fixtures, SQL visibility fragments under RLS, RLS fail-closed on new tables).
     Migrations `0000`–`0008`.
5. **Operator access, limits, privacy (FR-1.11–1.13)** — DONE (2026-12-23, ADR-0007)
   - [x] Super-admin impersonation (`impersonation_sessions`, `audit_logs` append-only with
     RLS + UPDATE/DELETE revoked), `POST /operator/impersonate` and
     `POST /operator/impersonate/end`, 30-minute JWT with `impersonator.sub` + `isid` and
     no refresh token, server-side session validation in both auth guards for immediate
     revocation on end/expiry/admin demotion, both identities audited on start/end,
     non-admin/nested/platform-admin-target/unconsented-minor rejections, `GET /auth/me`
     banner payload, and a persistent web `ImpersonationBanner` with countdown + exit.
   - [x] Central `RATE_LIMITS` policy catalogue (`RateLimitService.assertPolicy`,
     `consumePolicy`, `@RateLimit` + `RateLimitGuard`): auth limits unchanged (5 OTP
     sends/hour per phone, 20/IP/hour, login/2FA/verify limits) plus 10 impersonation
     starts/5 min per admin, 30 tutor messages/hour per user and 60 chat messages/min per
     user declared for Phases 5/6 controllers.
   - [x] `date_of_birth` required for email/OTP signup, `guardianConsent: true` required for
     under-18s (422 `guardian_consent_required`, consent timestamp stored), login/OTP/2FA/
     refresh/switch/impersonation blocked for unconsented minors (403), `PATCH /auth/me`
     profile completion for Google/legacy accounts, `auth_find_user_by_*` return DOB +
     consent, UTC age boundary tests.
   - [x] AI payload pseudonymization: `PII_PSEUDONYM_SECRET` env + production placeholder
     guard, pure `pseudonymizeAiPayload`/`buildPseudonym` (HMAC-SHA256 stable institution-
     scoped `usr_*` pseudonyms, recursive PII key redaction, identity pseudonymization,
     free-text scrubbing) and injectable `AiPrivacyService` (`forUser`/`pseudonymize`).
   - Verified: 104 unit tests (95 server in 15 files + 9 db visibility tests);
     `pnpm db:verify-rls` → 22 checks; `pnpm auth:verify` → 41 checks;
     `pnpm institutions:verify` → 89 checks; `pnpm permissions:verify` → 57 checks;
     `pnpm privacy:verify` → 54 checks (impersonation matrix, audit append-only, session
     revocation, rate limit, DOB/consent flows, AI pseudonymization, RLS fail-closed).
     Migrations `0000`–`0009`.
6. **Web** — DONE (2026-12-23, ADR-0008)
   - [x] Login/signup (with under-18 guardian consent), phone OTP request/verify, Google
     callback, 2FA challenge and TOTP enrollment/disablement, profile completion.
   - [x] Dashboard with institution creation/membership picker, institution switcher,
     institution/branches page, members table, role-aware navigation shell derived from
     role/scopes, and audited platform-admin impersonation launch/exit flow.
   - Verified: `pnpm build` (5 tasks), `pnpm typecheck` (7 tasks), `pnpm test` (104 tests);
     SSR smoke check for `/`, `/login`, `/signup`, `/login/otp`, `/app` with API + preview
     server; existing API suites still green: `db:verify-rls` 22, `auth:verify` 41,
     `institutions:verify` 89, `permissions:verify` 57, `privacy:verify` 54 (including the
     new `/auth/me` `platformAdmin` flag assertion).
7. **Tests / acceptance** — DONE (2026-12-23, ADR-0009)
   - [x] Unit tests for every `PolicyService` rule and permission matrix combination:
     explicit 8-role × 16-permission matrix table (128 asserted cells) in
     `packages/shared/src/permissions.test.ts`; 54 pure `evaluatePolicy` tests covering
     every scope, branch gate, target, publication date and exam-window edge; SQL fragment
     visibility tests.
   - [x] Table-driven acceptance verification (`pnpm acceptance:verify`) over every Phase 1
     endpoint × role (anonymous, platform admin, owner, admin, branch-scoped admin, teacher,
     TA, two students, parent, accountant) plus report-card publication time-condition
     tables (draft, future, published, newly published, republished, hidden again) and
     RFC 9457 error shape.
   - [x] Minimal `GET /api/v1/grades/report-cards/:studentUserId` endpoint guarded by
     `@RequirePermission('grade:view')` + `visibleGradesWhere` inside the tenant RLS
     transaction; a parent (or student) guessing another student's report-card ID gets
     **404 `report_card_not_found`** (same as random/malformed IDs).
   - [x] Unpublished/future grades return nothing to students and parents (404, no grade
     rows); staff scopes still see drafts in their own sections. Accepts Step 7's
     "unpublished grades return nothing" through the real HTTP stack.
   - [x] RLS verification: querying every tenant/auth table as `learnloop_app` without
     `app.institution_id` (and with a wrong institution id) sees zero rows, while the admin
     connection sees the same fixture rows and a valid tenant context sees only its rows;
     plus `db:verify-rls` 22 checks, permissions-verify DB rule checks (inactive enrollment,
     branch scope via `studentUserId`, tutor lock before/at/after exam window, revoked
     guardian links, invalid `now`, unknown scopes).
   - [x] ADR-0009: request context + RLS strategy (CLS, guard binding, transaction-local
     GUCs, `learnloop_app` `NOBYPASSRLS`, fail-closed policies, append-only audit, worker/
     socket rules, report-card 404 contract).
   - Verified: 274 unit tests (125 server in 15 files + 140 shared + 9 db visibility);
     `pnpm build` (5 tasks), `pnpm typecheck` (7 tasks), `pnpm test` (274 tests);
     `pnpm db:verify-rls` → 22 checks; `pnpm auth:verify` → 41 checks;
     `pnpm institutions:verify` → 89 checks; `pnpm permissions:verify` → 64 checks;
     `pnpm privacy:verify` → 54 checks; `pnpm acceptance:verify` → 711 checks.

---

## Phase 2 — Courses, Storage & Materials (Weeks 4–5) — DONE (2026-12-24, ADR-0010)

**Modules 2 (+ course structure from Module 1)**

- [x] 1. Course/section CRUD + academic sessions, sections, section staff, enrollments, calendar
  days (`/academic/sessions`, `/courses`, `/sections`, `/sections/:id/staff`,
  `/sections/:id/enrollments`, `/calendar-days`; `course:manage` + ABAC visibility; migration
  `0010`).
- [x] 2. `StorageDriver` interface (`putStream`, `getStream(range)`, `delete`, `exists`,
  `presignUpload`, `presignDownload`, plus `move`/`stat`/chunked multipart methods) with
  `LocalDisk` and `S3` (MinIO) implementations chosen by config only; shared contract tests
  run against both drivers (MinIO contract test executed).
- [x] 3. Streaming upload pipeline: hash on the fly → temp file → `fsync` → atomic rename;
  memory stays flat under 10 concurrent 2 GB uploads — measured with `pnpm storage:bench`:
  10 × 2048 MiB in 300 s, peak RSS growth **5.2 MiB** (59.1 → 64.3 MiB).
- [x] 4. Resumable chunked uploads (8 MB chunks, up to 4 GB): upload session with received-chunk
  bitmap + optional expected SHA-256; `PUT /uploads/:id/chunks/:index`,
  `POST /uploads/:id/complete`, `GET /uploads/:id`, `DELETE /uploads/:id`; S3 multipart on the
  S3 driver.
- [x] 5. Magic-byte validation allowlist per context (`lesson` PDF/DOCX/PPTX ≤ 4 GB;
  `submission` PDF/DOCX/PNG/JPEG ≤ 1 GB; `avatar` PNG/JPEG/WebP ≤ 5 MB) with signature table
  unit tests; client MIME types are never trusted.
- [x] 6. Quarantine flow: uploads land in `quarantine/` → ClamAV INSTREAM scan (BullMQ `media`
  job in `async` mode, inline in dev) → content-addressed `blobs/ab/cd/<sha256>`; infected
  objects are deleted, quota released, and an immediate uploader notification event is
  recorded (`media.infected_notification`; delivery lands with the Phase 8 notify worker).
- [x] 7. Content-addressable blobs `blobs/ab/cd/<sha256>` with ref-counting + dedupe; deleting
  a material orphans the blob and GC runs after `BLOB_ORPHAN_GRACE_HOURS` (default 24 h) via
  `StorageHousekeepingService.cleanupInstitution`.
- [x] 8. Lesson materials: PDF/PPTX/DOCX upload and viewer (`/app/materials/:id` inline PDF/image
  preview, download fallback); HTTP Range downloads, ETags/`If-None-Match` 304, 416 with
  `Content-Range: bytes */size`, RFC 5987 Unicode (Bangla) `Content-Disposition`.
- [x] 9. Quotas: per-institution storage reserved atomically at upload start
  (`storage_reserved_bytes` conditional UPDATE), converted to `storage_used_bytes` only for new
  blobs, released on abort/expiry/rejection/infection; abandoned sessions and temp files
  cleaned after 24 h (housekeeping hook for Phase 8).
- [x] 10. Web: `/app/courses` (courses, sessions, sections, quota), `/app/courses/$courseId`
  (course edit/delete, section create), `/app/sections/$sectionId` (materials, resumable
  chunked upload with progress/cancel, download/delete, staff/enrollments), teacher library
  `/app/library`, material viewer `/app/materials/$materialId`.
- [x] 11. Tests: storage driver contract tests (local + MinIO), magic-byte table, filename
  RFC 5987, quota race; Phase 2 verifier:
  - Verified: `pnpm build`, `pnpm typecheck`, `pnpm test`; `pnpm db:verify-rls` → 35 checks;
    `pnpm phase2:verify` → **147 checks, 0 skipped** (real Postgres RLS + Redis/BullMQ async
    worker scan + LocalDisk and S3/MinIO contract); Phase 1 verifiers remain green
    (`auth:verify` 41, `institutions:verify` 89, `permissions:verify` 64, `privacy:verify` 54,
    `acceptance:verify` with Phase 2 tenant tables); `pnpm storage:bench` PASS (see item 3).

---

## Phase 3 — Video Pipeline & Background Jobs (Weeks 6–8) — DONE 2026-12-24

**Modules 2 (playback) + 3** — see `docs/adr/0011-video-pipeline-background-jobs.md`

- [x] 1. BullMQ queues `media`, `transcribe`, `grading`, `ai`, `pdf`, `notify`, `io`; unified
  `VideoWorker` on `media` (concurrency 1–2) + `transcribe`; probe/finalize pipelines modeled as
  BullMQ Flows (parent/child jobs) with deterministic dash-separated job ids derived from logical
  idempotency keys (`transcode:{assetId}:{chunk}:{rendition}`).
- [x] 2. Lesson state machine `uploading → quarantined → processing → playable → ready | failed |
  infected` driven by the upload lifecycle registry (`MediaLifecycleRegistry`) and video jobs;
  students only see `playable`/`ready`.
- [x] 3. `ffprobe` (duration, codecs, dimensions, keyframes) → GOP-aligned chunks (~2 min) →
  parallel per-rendition HLS transcode (240p/360p/720p/1080p, never upscaling) → progressive
  rendition playlist publication (360p → `playable`) + master playlist → `ready`.
- [x] 4. Idempotent chunk jobs (committed chunks skip on re-run), temp prefix → commit, retryable
  vs permanent error classification, exponential backoff + jitter, `GET /admin/video/issues` and
  `POST .../retry` / `.../discard` (owner/admin all sections, teacher own sections, TA assigned);
  web `/app/video-issues` page.
- [x] 5. Child-process discipline in `FfmpegRunner`: configured binaries, timeouts, bounded
  stderr capture, `-progress pipe:1` parsing, SIGTERM→SIGKILL clean kill on timeout/abort/shutdown,
  logging-based failure detection for exit-0 FFmpeg errors.
- [x] 6. Thumbnails + seek-preview sprite sheet (`sprite_meta`); audio extraction → Whisper
  webservice → WebVTT captions → `transcripts`; deterministic dev fallback when ASR is unreachable
  (production fails/retries).
- [x] 7. Protected HLS playback: enrolment/ABAC check issues short-lived signPlaybackToken;
  master/rendition/chunk playlists served by API with segment/key URIs rewritten to short-lived
  signed URLs; AES-128 option with keys encrypted at rest; tampered/unsigned/token-missing requests
  rejected (403/401).
- [x] 8. Progress events `{stage, percent}` published to Redis throttled to 4/sec (250 ms per
  lesson) and exposed via `GET /lessons/:id/progress` (Socket.IO delivery lands in Phase 6);
  per-tenant Redis concurrency limits + plan/progressive priority.
- [x] 9. Web: `/app/sections/$sectionId` video lesson list + resumable chunk upload with live
  progress/cancel; `/app/lessons/$lessonId` HLS player (`hls.js`, native fallback, captions);
  vertical slice teacher upload → scan → probe → transcode → playable → ready → student playback
  verified end-to-end.
- [x] 10. Chaos/targets: simulated worker failure at 8/9 chunks → retry redoes only the failed
  chunk, all committed chunks untouched (verifier); 1-hour/4-core 10-minute target is architectural
  (GOP-aligned parallel chunks, progressive publication) and not wall-clock benchmarked in CI.
- [x] 11. Verification: `pnpm build`, `pnpm typecheck`, `pnpm test` (192 server tests in 20 files,
  9 db tests); `pnpm db:verify-rls` → 50 checks (5 Phase 3 tables added); `pnpm phase3:verify` →
  **73 checks, 0 skipped** (real FFmpeg fixture, RLS app role, Redis/BullMQ worker in-process);
  existing Phase 1/2 verifiers updated for Phase 3 tenant tables and green.

---

## Phase 4 — Assignments, Grading & Plagiarism (Weeks 9–10)

**Module 4**

1. Assignment types: file upload, text answer, MCQ, handwritten photo, code (language, starter
   files, visible + hidden tests).
2. Deadline policy: due date, grace period, late penalty per day, hard lock, per-student
   extensions, must fall inside the academic session.
3. Versioned submissions with immutable server receipt time + SHA-256 and downloadable receipt.
4. Handwritten homework: 1–20 photos → auto-rotate, strip EXIF GPS, deskew, compress, merge to
   PDF, OCR.
5. Code ZIP extraction guards (zip-slip, entry count, total size, compression ratio).
6. `sandbox-runner` executor: fresh container per run, no network, read-only rootfs, tmpfs workdir,
   CPU/memory/PID limits, wall-clock timeout, output cap, non-root, seccomp; verdicts Accepted /
   Wrong Answer / TLE / MLE / Runtime Error / Compile Error; hidden tests never leave the server.
7. Rubrics with per-criterion scores + inline PDF annotations (page + coordinates); optimistic
   locking (second concurrent save → 409).
8. AI-assisted feedback for short answers (rubric suggestions, labeled "AI-assisted", human confirms).
9. Grade publication: invisible until published; publishing emits outbox events → notifications;
   post-publish changes require a reason and are audited.
10. Plagiarism: text via pgvector k-NN within assignment; code via winnowing fingerprints; exact
    copies via SHA-256; similarity report UI with highlighted overlap (never auto-penalize).
11. Bulk export ZIP (`roll_name/version/`) streamed to storage, link delivered over socket.
12. Deadline scheduler jobs + sweeper (first slice of Module 8).
13. Chaos: deadline rush — 500 students × 20 MB in the final minute, every submission receipted,
    nothing lost; hostile code (fork bomb, infinite loop, network call, `/etc/passwd`, 10 GB output).

---

## Phase 5 — AI Tutor & Semantic Search (Weeks 11–12)

**Module 5**

1. Chunking: transcripts (ts_start/ts_end), PDFs (page), slides (slide) respecting sentence/heading
   boundaries with overlap → `content_chunks(embedding vector(N), embedding_model, tsv)`.
2. Embeddings job with provider interface (Ollama locally, hosted API swappable); re-embedding
   backfill into a new column, atomic switch.
3. HNSW cosine index; GIN on `tsv` + trigram indexes for Bangla; hybrid search with Reciprocal
   Rank Fusion, all ABAC filters in the same SQL query; handle post-filter recall (iterative scans
   or per-course partial indexes).
4. Semantic lecture search returning lessons with clickable timestamps.
5. "Ask your course" tutor: course-scoped retrieval, streaming tokens, citations (lesson @ 14:32,
   notes.pdf p.7), refuses when material doesn't cover it.
6. Tutor modes (Explain / Hint-only / Off during exam) driven by ABAC time rules.
7. Prompt-injection defenses: delimited context, Zod-validated outputs, no direct grade changes;
   output content filter; 90-day chat retention; aggregated topics only for teachers.
8. Question bank intelligence: near-duplicate flags, draft practice MCQs into a teacher review queue.
9. Weak-topic recommendations from missed quiz questions → nearest lesson segments.
10. Evaluation harness: ~40 golden questions, recall@5 and MRR; tune chunk size/weights.
11. Token metering per institution with plan limits.
12. Tests: retrieval golden set, prompt-injection chaos test #9.

---

## Phase 6 — Real-Time, Live Classes & QR Attendance (Weeks 13–14)

**Module 6 (+ FR-9.1)**

1. Socket.IO gateway: JWT handshake auth, re-auth on expiry, rooms `user:{id}`, `section:{id}`,
   `quiz:{sessionId}`, `class:{liveId}`, `exam-monitor:{examId}`; permission checked on join, kick
   on revocation; Redis adapter.
2. Live quiz engine: 6-digit join code; states lobby → question → reveal → leaderboard → ended;
   server-authoritative timers; correct answer never sent before reveal; late answers rejected;
   speed-weighted scoring in Redis sorted sets; reconnect snapshot; aggregated counts ≤1/sec;
   2,000 participants across replicas.
3. LiveKit classes: role-based tokens (teacher publishes, students subscribe until hand approved);
   chat, Q&A with upvotes, raise hand, polls, moderation (mute/delete/slow mode); automatic
   attendance (≥70% join duration); signed idempotent recording webhook → Module 3 pipeline.
4. Live exam monitor events and presence via Redis TTL heartbeats; persisted notification badge.
5. Rotating QR attendance: 15-second windows, HMAC(session, window), accepts current + previous
   only; optional geofence/device binding; manual marking with audited bulk edits.
6. ADR: socket catch-up strategy (last-event-ID replay vs Query invalidation).
7. Chaos: quiz at scale (2,000 sockets × 3 replicas, no answer leak); QR screenshot reused after
   30 s is rejected.

---

## Phase 7 — Online Exams (Weeks 15–16)

**Module 7 + Module 8 precise timers**

1. Question types: MCQ, short answer, handwritten upload, code; fixed windows and flexible windows
   (start any time in range, N minutes once started); per-student accommodations.
2. Paper release only at start time through every path (API, socket, cached route); starting creates
   `exam_attempt` with `deadline_at = min(started_at + duration + accommodation, window_end)`.
3. Server-authoritative timer: client gets server time offset at start.
4. Randomization from stored seed (questions + options), question pools balanced by difficulty.
5. Autosave with short debounce + client sequence number (stale saves never overwrite newer);
   saves after deadline + grace rejected; resume anywhere with saved answers.
6. Auto-submit via delayed BullMQ job at `deadline_at` + reconciliation sweeper.
7. Proctoring signals (soft evidence, timeline UI): tab hidden, fullscreen exit, paste, two
   simultaneous sessions, IP changes.
8. MCQ auto-grading on submit; answer keys never leave the server; other types → grading queue.
9. Results: merit list with tie-breaking, re-evaluation workflow (request → review → audited change),
   staff paper-view logging.
10. Scheduler: leader-elected execution (ADR), delayed jobs with deterministic IDs created on save,
     minute sweeper correcting missed state transitions, timezone-safe UTC storage.
11. Chaos: device switch mid-exam; paper leak attempt 1 minute early; edited exam time; out-of-order
     autosave; scheduler outage 09:58–10:03.

---

## Phase 8 — Parents, Fees, Notifications, Audit (Weeks 17–18)

**Module 8 (recurring) + Module 9**

1. Fee plans per course/section, invoices with partial payments, waivers/scholarships approval
   workflow (accountant proposes, admin approves), PDF receipts, reconciliation report; money in
   integer minor units.
2. Payment gateway webhook: signature verification, idempotency on gateway txn id, out-of-order
   events, nightly reconciliation.
3. Parent portal: child switcher, attendance calendar, published grades, fees, announcements; no
   drafts, AI chats or unpublished grades.
4. Notifications: in-app, email, SMS behind provider interface with fallback; per-user preferences;
   quiet hours (no SMS 22:00–08:00); EN + BN templates; deduplication.
5. Announcements for institution/branch/section with read receipts and scheduled publishing.
6. Recurring jobs: daily absent alert 11:00 local (dedup per guardian per day); weekly parent report
   Friday 18:00 (Gotenberg PDF + SMS summary); fee reminders at −7 d, due date, +3 d re-checking
   payment state at send time; monthly invoices on the 1st (idempotent per student+month);
   housekeeping (temp files, cold-storage video move, AI chat purge after 90 days, archive sessions,
   next audit partition, usage rollups, materialized view refresh).
7. Admin "Scheduled tasks" page: last run, duration, status, next run, "run now".
8. Audit log: append-only, hash-chained, DB role cannot UPDATE/DELETE; covers grade changes,
   exam-paper views, attendance corrections, fee waivers, role changes, impersonation; nightly
   chain verification job.
9. Data rights: background ZIP export; account deletion anonymizes PII while keeping academic records.
10. Chaos: guardian boundary 404s; fee race (payment at 10:59 vs reminder at 11:00); duplicate
    webhook ×3 = one payment; tampered grade flagged by chain check; SMS provider outage with
    fallback + exactly-once delivery + quiet hours.

---

## Phase 9 — Hardening & Delivery (Weeks 19–20)

1. Remaining chaos acceptance tests (#1–16 in the spec §15) scripted in `tests/chaos/`.
2. k6 load tests in `tests/load/`: autosave (p95 < 150 ms with 1,000 exam takers saving every 5 s),
   quiz sockets (2,000 participants, answer→leaderboard < 1 s), uploads.
3. Playwright e2e in `tests/e2e/`: full exam flow; quiz with multiple browser contexts.
4. Observability: correlation ID request → job → socket event; metrics (queue depth, transcode speed,
   grading latency, socket connections, scheduler lag, SMS delivery rate); Jaeger traces; Grafana/
   Prometheus dashboards; separate liveness/readiness probes.
5. Performance checks: gradebook < 300 ms for 200 students; hybrid search p95 < 500 ms.
6. Low-bandwidth & accessibility pass: 240p rendition, lazy lists, keyboard/screen-reader exam UI.
7. Deployment, backups, secrets, runbooks.

---

## Stretch goals (after Phase 9)

LTI 1.3, offline PWA with downloadable lessons, adaptive learning paths, WebRTC office hours over
Socket.IO, dropout-risk early warning, React Native app with push notifications.

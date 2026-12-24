# LearnLoop

**Learning & Assessment Platform for Coaching Centers and Schools** — built from
`LearnLoop.pdf` (Project Specification v1.0).

A multi-tenant platform where an institution runs its whole teaching cycle in one place:
adaptive-streaming lectures, a course-scoped AI tutor, auto-graded assignments with
plagiarism checks, live quizzes and timed exams, rotating-QR attendance, fee reminders
and automatic parent reports.

| Layer | Choice |
| --- | --- |
| Frontend | TanStack Start + TanStack Router + React 19 + Vite |
| Backend | NestJS modular monolith — three entry points: `api`, `worker`, `scheduler` |
| Database | PostgreSQL + `pgvector` + `pg_trgm`, Drizzle ORM (`drizzle-kit` migrations) |
| Jobs / Realtime | Redis + BullMQ, Socket.IO + Redis adapter (Phases 3–6) |
| Storage | `StorageDriver` abstraction — LocalDisk / S3 (MinIO locally) |
| Sandbox | Separate `sandbox-runner` service on an isolated host, no DB credentials |
| Media / AI / Docs | FFmpeg, Whisper, Ollama, Gotenberg, Tesseract, ClamAV |
| Dev infra | Docker Compose (`infra/docker-compose.yml`) |

## Repository layout

```
F:\LearnLoop
├─ apps/
│  ├─ web/                 # TanStack Start frontend (port 3000)
│  ├─ server/              # NestJS: main.api.ts · main.worker.ts · main.scheduler.ts
│  └─ sandbox-runner/      # isolated code-execution service (skeleton until Phase 4)
├─ packages/
│  ├─ db/                  # Drizzle schema, migrations (drizzle/), seed, withTenant()
│  └─ shared/              # permissions, role matrix, shared schemas (CJS + ESM)
├─ infra/
│  ├─ docker-compose.yml   # postgres, redis, minio, mailpit + optional profiles
│  ├─ postgres/init/       # 001-extensions.sql (vector, pg_trgm, pgcrypto)
│  └─ prometheus/          # scrape config
├─ docs/
│  ├─ ROADMAP.md           # step-by-step plan for every phase
│  └─ adr/                 # architecture decision records
├─ tests/{e2e,load,chaos}/ # Playwright, k6 and chaos suites (added per phase)
└─ LearnLoop.pdf           # source specification
```

## Prerequisites

- **Node.js ≥ 22.12** (tested on v24.20) and **pnpm 12** (`npm i -g pnpm@latest` or `corepack enable pnpm`)
- **Docker Desktop** (with Compose v2, WSL 2 backend) for Postgres, Redis, MinIO, Mailpit and the optional services

## Quickstart

```powershell
# 1. Configure environment (single root .env shared by every package)
Copy-Item .env.example .env

# 2. Install workspace dependencies
pnpm install

# 3. Start the core infrastructure (requires Docker Desktop)
pnpm infra:up

# 4. Apply migrations and seed the permission catalogue
pnpm db:migrate
pnpm db:seed

# 5. Run the API (4000) and web app (3000) together with Turborepo
pnpm dev
```

| URL | What |
| --- | --- |
| http://localhost:3000 | TanStack Start web app |
| http://localhost:4000/api/v1/health/live | API liveness probe |
| http://localhost:4000/api/v1/health/ready | API readiness probe |
| http://localhost:4000/docs | OpenAPI (Swagger UI) |
| http://localhost:8025 | Mailpit inbox (with `pnpm infra:up`) |
| http://localhost:9001 | MinIO console (`learnloop` / `learnloop-secret`) |

Individual processes:

```powershell
pnpm dev:web           # Vite dev server on :3000
pnpm dev:api           # NestJS API in watch mode on :4000
pnpm dev:worker        # NestJS worker entry point
pnpm dev:scheduler     # NestJS scheduler entry point
pnpm dev:sandbox       # sandbox-runner skeleton on :4100

pnpm build             # turbo build across all workspaces
pnpm typecheck         # tsc --noEmit everywhere
pnpm test              # unit tests (vitest)
```

Optional Docker Compose profiles (enable when the matching phase needs them):

```powershell
docker compose -f infra/docker-compose.yml --profile docs up -d           # Gotenberg
docker compose -f infra/docker-compose.yml --profile scan up -d           # ClamAV
docker compose -f infra/docker-compose.yml --profile ai up -d             # Ollama + Whisper
docker compose -f infra/docker-compose.yml --profile rtc up -d            # LiveKit
docker compose -f infra/docker-compose.yml --profile observability up -d  # Jaeger + Prometheus
```

### Running without Docker

The app only needs `DATABASE_URL`; any PostgreSQL 17 instance with `pgvector` and `pg_trgm`
works (managed Postgres or a native install). Redis, MinIO and the optional services can be
added later when the matching module needs them.

> The local MinIO service uses `elestio/minio` because upstream `minio/minio` / `minio/mc`
> images are no longer on Docker Hub — see `docs/adr/0002-minio-image.md`.

## Current status — Phase 0, Phase 1, Phase 2 and Phase 3 complete

- [x] pnpm + Turborepo monorepo with `apps/*` and `packages/*`
- [x] `infra/docker-compose.yml` — core services + optional profiles (docs, scan, ai, rtc, observability)
- [x] `@learnloop/db` — Drizzle setup, `casing: 'snake_case'`, extension migration (`vector`, `pg_trgm`, `pgcrypto`) and initial tenancy + academic migration (14 tables)
- [x] `@learnloop/shared` — permission catalogue, system roles and the spec's role→permission→scope matrix with unit tests
- [x] `@learnloop/server` — NestJS 12 with `main.api.ts`, `main.worker.ts`, `main.scheduler.ts`, Zod-validated env, Helmet, CORS allowlist, cookie parser, Swagger, health endpoints, unit tests
- [x] `@learnloop/web` — TanStack Start landing page consuming `@learnloop/shared` (verified SSR)
- [x] `@learnloop/sandbox-runner` — health-checked skeleton
- [x] ADR template + ADR-0001 (foundation decisions), ADR-0002 (MinIO image)
- [x] Local stack verified on Docker Desktop (WSL 2): `postgres`, `redis`, `minio`, `mailpit` healthy; migrations applied (14 tables, `vector`/`pg_trgm`/`pgcrypto` installed); 16 permissions seeded
- [x] Phase 1 Step 1 — RLS baseline: `learnloop_app` runtime role (no superuser/BYPASSRLS), fail-closed policies + `FORCE ROW LEVEL SECURITY` on all 18 tenant/auth tables, `pnpm db:verify-rls` (18 checks), Nest `DatabaseService` (`withTenant`/`withUser`/`transaction`) + `nestjs-cls` correlation context, `/health/ready` pings Postgres + Redis, auth tables (`refresh_tokens`, `otp_codes`, `totp_secrets`, `guardian_invites`) — see `docs/adr/0003-rls-baseline-and-auth-tables.md`

- [x] Phase 1 Step 2 — Auth core: email+password signup (Argon2id), phone OTP signup/login (HMAC-hashed, 5-min expiry, 5 attempts, Redis rate limits), 15-min JWT access tokens, rotating opaque refresh tokens (SHA-256 stored, httpOnly SameSite=Strict cookie, family reuse detection), TOTP 2FA (AES-256-GCM secret, login challenge flow), Google OIDC (PKCE + JWKS, 503 until configured), RFC 9457 problem+json errors — see `docs/adr/0004-auth-core.md`
- [x] Phase 1 Step 3 — Institutions & onboarding: institution bootstrap with default branch and seeded system roles/permissions, branches, institution switching (`inst`/`role`/`scopes` claims, active institution persisted on the refresh token), mandatory admin 2FA enforcement + Google staff/student restriction, guardian linking via per-student HMAC link codes or SMS invites with many-to-many guardian↔child links and parent child switcher, bulk CSV/XLSX student onboarding as a BullMQ `io` job (idempotent re-upload, downloadable per-row error report) — see `docs/adr/0005-institutions-onboarding.md`
- [x] Phase 1 Step 4 — Permissions & ABAC: `@RequirePermission` + global `PermissionsGuard` (replacing `@InstitutionRoles`), two-level Redis permission cache with pub/sub invalidation and DB fallback, `PolicyService.can(user, action, resource, now)` over section/TA assignment, enrollment, guardian links, branch scope and time rules (published grades, exam window, tutor lock), reusable `visibleSectionsWhere`/`visibleGradesWhere` SQL fragments, minimal `exams`/`grades` schema + RLS (migration `0008`) — see `docs/adr/0006-permissions-abac.md`
- [x] Phase 1 Step 5 — Operator access, limits & privacy: audited super-admin impersonation (`impersonation_sessions`, append-only `audit_logs` with both identities, 30-minute bearer token with `impersonator.sub` + `isid`, server-side session validation for immediate revocation, `POST /operator/impersonate` + `/end`, persistent web `ImpersonationBanner` with countdown and exit), centralized Redis `RATE_LIMITS` policies (`RateLimitService.assertPolicy`, `@RateLimit` + `RateLimitGuard`) covering OTP/login/2FA/impersonation plus 30 tutor messages/hour and 60 chat messages/min for later modules, `date_of_birth` + guardian consent enforcement for under-18 accounts (`PATCH /auth/me` profile completion), and AI payload pseudonymization (`PII_PSEUDONYM_SECRET`, `pseudonymizeAiPayload`, `AiPrivacyService`) — see `docs/adr/0007-operator-privacy.md`
- [x] Phase 1 Step 6 — Web UI: TanStack Start auth flows (`/login` with inline TOTP challenge, `/signup` with under-18 guardian consent, `/login/otp` request/verify with optional new-account details, `/auth/callback` Google landing), `AuthProvider` with `sessionStorage` access token + httpOnly refresh rotation + impersonation fallback and `problem+json` error mapping, protected `/app` shell with role-aware navigation from role/scopes (`buildNavigation`), institution switcher (`POST /auth/switch-institution`), dashboard membership picker + create-institution form, `/app/institution` (details/branches/add branch), `/app/members`, `/app/profile` (`PATCH /auth/me`), `/app/security` (TOTP setup/enable/disable), and `/app/operator` audited impersonation launch (saves the Step 5 session record and hard-navigates so the banner/provider pick it up); `GET /auth/me` now exposes `platformAdmin` for the shell — see `docs/adr/0008-web-ui.md`
- [x] Phase 1 Step 7 — Tests / acceptance: explicit 8-role × 16-permission matrix unit table, 54 exhaustive `evaluatePolicy` scope/branch/time rule tests, minimal `GET /grades/report-cards/:studentUserId` endpoint (`@RequirePermission('grade:view')` + `visibleGradesWhere` under RLS; invisible/unpublished target returns `404 report_card_not_found`, including a parent guessing another student's id), and table-driven `pnpm acceptance:verify` covering every Phase 1 endpoint × role (anonymous, platform admin, owner, admin, branch admin, teacher, TA, students, parent, accountant), report-card publication time conditions, published-grade visibility transitions, and no-context/wrong-tenant RLS zero-row checks across every tenant/auth table — see `docs/adr/0009-request-context-rls-strategy.md`

### Phase 2 — Courses, Storage & Materials (done 2026-12-24, ADR-0010)

- [x] Academic structure (migration `0010`): academic sessions, courses, sections (branch/capacity), section staff (`teacher`/`ta`), enrollments (capacity/unique active, roll number), calendar days; RLS forced on `storage_blobs`, `upload_sessions`, `uploads`, `lesson_materials`; `institutions.storage_used_bytes`/`storage_reserved_bytes`; `course:manage` + ABAC section visibility.
- [x] `StorageDriver` (`putStream`, `getStream(range)`, `delete`, `move`, `exists`, `stat`, `presignUpload`, `presignDownload`, chunked multipart methods, `cleanupTemp`) with `LocalDiskDriver` (temp + fsync + atomic rename, `.parts` staging) and `S3Driver` (AWS SDK v3 / MinIO multipart + presign) selected only by `STORAGE_DRIVER`; shared contract tests run against both.
- [x] Restricted uploads: 4 GB max via resumable 8 MB chunks with a received-chunk bitmap and optional expected SHA-256; magic-byte allowlist per context (`lesson` PDF/DOCX/PPTX, `submission` PDF/DOCX/PNG/JPEG, `avatar` PNG/JPEG/WebP) and size limits; client MIME never trusted.
- [x] Quarantine → ClamAV INSTREAM scan (`media` BullMQ queue in `async` mode; inline dev mode; fail-closed in production) → content-addressed `blobs/ab/cd/<sha256>`; infected objects deleted, quota released, `media.infected_notification` recorded immediately for the uploader.
- [x] Blob ref-counting + dedupe + orphan GC after grace period; material soft-delete; per-institution quota reserved atomically at upload start, converted on clean only for new blobs, released on abort/expiry/rejection/infected; `StorageHousekeepingService` expires sessions/temp files after 24 h (hook for Phase 8 scheduler).
- [x] Lesson materials with HTTP Range (206/416 + `Content-Range: bytes */size`), strong SHA-256 ETags (`If-None-Match` 304), RFC 5987 Unicode (Bangla) `Content-Disposition`; inline PDF/image viewer + download fallback for DOCX/PPTX.
- [x] Web: `/app/courses`, `/app/courses/$courseId`, `/app/sections/$sectionId` (materials, resumable chunked upload with progress/cancel, staff/enrollments, quota), `/app/materials/$materialId` viewer, teacher library `/app/library`.
- [x] Streaming memory measured: `pnpm storage:bench` → 10 concurrent × 2 GiB = 20 GiB through `LocalDiskDriver.putStream` (hash-on-the-fly → temp → fsync → rename) in 300 s with peak RSS growth **5.2 MiB** (59.1 → 64.3 MiB).
- [x] Verification: `pnpm db:verify-rls` → 35 checks; `pnpm phase2:verify` → **147 checks, 0 skipped** (courses/sections/staff/enrollments/calendar, uploads/quarantine/dedupe/GC/abort/expiry/quota race, Range/ETag/416/Bangla filenames, cross-tenant RLS, LocalDisk + MinIO contract, async worker scan); 164 server unit tests in 19 files; Phase 1 verifiers updated and green.

### Phase 3 — Video Pipeline & Background Jobs (done 2026-12-24, ADR-0011)

- [x] Migration `0011`: tenant tables `media_assets`, `lessons`, `media_renditions`, `transcode_chunks`, `transcripts` (RLS forced, grants to `learnloop_app`); upload lifecycle registry decouples `MediaModule` from `VideoModule`.
- [x] BullMQ queues `media` (worker concurrency 1–2), `transcribe`, `grading`, `ai`, `pdf`, `notify`, `io`; unified `VideoWorker` on `media` + `transcribe`; probe/finalize pipelines as BullMQ Flows with deterministic idempotent job ids (`transcode:{assetId}:{chunk}:{rendition}` logical key → dash-separated queue id).
- [x] Lesson state machine `uploading → quarantined → processing → playable → ready | failed | infected`: resumable upload → quarantine scan → `ffprobe` → GOP-aligned chunks → parallel HLS transcode (240p/360p/720p/1080p, no upscaling) → progressive playlist publication (`playable` at 360p) → poster/sprite → audio → Whisper VTT captions → `ready`.
- [x] `FfmpegRunner` child-process discipline (paths, timeouts, stderr capture, `-progress pipe:1`, SIGTERM→SIGKILL, exit-0 error detection); local static FFmpeg/ffprobe auto-resolved from gitignored `infra/data/tools/ffmpeg/`.
- [x] Temp-prefix upload then move/delete commit; `PermanentVideoError` vs `RetryableVideoError` (bounded attempts, exponential backoff + jitter, lock/stalled settings); processing issues API + `/app/video-issues` page with retry (only unfinished chunks redone) and discard (jobs cancelled, blob ref-count released).
- [x] Thumbnails + seek-preview sprite sheet with metadata; audio extraction → Whisper (`WHISPER_URL`, compose `ai` profile) → WebVTT captions → `transcripts`; deterministic `dev-fallback` transcript in non-production when ASR is unreachable.
- [x] Protected HLS playback: enrolment/ABAC check issues short-lived playback token; API-served playlists rewrite variant/segment/key URIs to short-lived signed URLs; optional AES-128 with keys encrypted at rest (`v1.` AES-256-GCM); tampered/unsigned/missing-token requests rejected.
- [x] Progress `{stage, percent}` written to Redis throttled to 4/sec (250 ms per lesson) and exposed via `GET /lessons/:id/progress` (Socket.IO relay arrives in Phase 6); per-tenant Redis concurrency caps + plan/progressive priority.
- [x] Web: `/app/sections/$sectionId` video upload with resumable chunks + live progress/cancel; `/app/lessons/$lessonId` student player using `hls.js` with captions and live progress polling.
- [x] Verification: `pnpm db:verify-rls` → **50 checks**; `pnpm phase3:verify` → **73 checks, 0 skipped** (real FFmpeg fixture, async worker, AES-128 signed playback, progressive `playable`→`ready`, failed-chunk retry resume, corrupt failure/retry/discard, EICAR infected lesson, tenant/RLS boundaries); 192 server unit tests in 20 files, 9 db tests.

Runtime connects as `learnloop_app` via `DATABASE_URL`; migrations/seeds use `DATABASE_ADMIN_URL`.
Copy `.env.example` to `.env` before running anything. `pnpm db:migrate` provisions the
`learnloop_app` password from `APP_DB_PASSWORD` (never hardcoded in SQL); production env
validation refuses placeholder secrets, the dev `DATABASE_URL` and non-https `WEB_ORIGIN`.

Verification scripts (need Postgres + Redis running):

```powershell
pnpm db:verify-rls                       # 50 RLS checks (all tenant tables incl. Phase 2 storage + Phase 3 video tables)
pnpm build; pnpm auth:verify             # 41 auth flow checks
pnpm build; pnpm institutions:verify     # 89 institutions/guardian/onboarding checks (starts the real worker in-process)
pnpm build; pnpm permissions:verify      # 64 permission guard / cache / ABAC / visibility checks
pnpm build; pnpm privacy:verify          # 54 operator impersonation / audit / rate-limit / consent / AI privacy / RLS checks
pnpm build; pnpm phase2:verify           # 147 Phase 2 checks (courses, uploads, quarantine, GC, quota race, Range/ETag, RLS, storage contract)
pnpm build; pnpm phase3:verify           # 73 Phase 3 checks (real FFmpeg video pipeline, signed/AES HLS playback, retry/resume, RLS)
pnpm build; pnpm acceptance:verify       # endpoint × role / report-card time-condition / 404 / RLS acceptance checks
pnpm storage:bench                       # 10 concurrent 2 GiB streams through LocalDiskDriver (memory budget check)
```

Environment keys for Phase 2: `STORAGE_DRIVER=local|s3`, `STORAGE_LOCAL_ROOT`,
`S3_ENDPOINT`/`S3_REGION`/`S3_ACCESS_KEY`/`S3_SECRET_KEY`/`S3_BUCKET`/`S3_FORCE_PATH_STYLE`,
`CLAMAV_HOST`/`CLAMAV_PORT`, `MEDIA_SCAN_MODE=inline|async` (use `async` with `pnpm dev:worker`
to scan via the BullMQ `media` queue), `UPLOAD_CHUNK_SIZE_BYTES` (default 8 MiB),
`UPLOAD_SESSION_TTL_HOURS` (default 24), `BLOB_ORPHAN_GRACE_HOURS` (default 24). In development
with ClamAV not running, EICAR detection keeps the scan deterministic; production fails closed
when ClamAV is unreachable.

Environment keys for Phase 3: `FFMPEG_PATH`, `FFPROBE_PATH`, `HLS_CHUNK_SECONDS`,
`HLS_SEGMENT_SECONDS`, `HLS_RENDITIONS`, `HLS_ENCRYPTION=none|aes128`,
`HLS_SIGNING_SECRET` (placeholder rejected in production), `HLS_PLAYBACK_TOKEN_TTL_SECONDS`,
`HLS_PLAYLIST_URL_TTL_SECONDS`, `HLS_SEGMENT_URL_TTL_SECONDS`, `HLS_SPRITE_MAX_FRAMES`,
`FFMPEG_PROBE_TIMEOUT_MS`, `FFMPEG_TRANSCODE_TIMEOUT_MS`, `FFMPEG_IO_TIMEOUT_MS`,
`WHISPER_URL`/`WHISPER_MODEL`/`WHISPER_LANGUAGE`/`WHISPER_TIMEOUT_MS`,
`MEDIA_WORKER_CONCURRENCY`, `IO_WORKER_CONCURRENCY`, `TENANT_TRANSCODE_CONCURRENCY`,
`VIDEO_PIPELINE_ATTEMPTS`, `VIDEO_JOB_BACKOFF_MS`, `VIDEO_JOB_BACKOFF_JITTER`,
`MEDIA_JOB_LOCK_MS`, `MEDIA_STALLED_INTERVAL_MS`. For captions run the Whisper service:
`docker compose -f infra/docker-compose.yml --profile ai up -d whisper` (host
`http://localhost:9010`). Without it, non-production uses a deterministic fallback
transcript; production fails/retries. To verify locally, either put `ffmpeg`/`ffprobe`
on `PATH`, place static binaries under `infra/data/tools/ffmpeg/` (gitignored), or set
`FFMPEG_PATH`/`FFPROBE_PATH` explicitly.

The acceptance suite runs against the compiled `dist` output as `learnloop_app` with real
Postgres + Redis and verifies RFC 9457 problem+json error shape for every denied/error matrix
cell. It cleans up its fixtures and Redis keys on exit.

Endpoints added in Step 3 (all under `/api/v1`, RFC 9457 errors, Swagger at
http://localhost:4000/docs):

- `auth/switch-institution` — exchange the session for a tenant-scoped access token.
- `institutions` (`GET`), `institutions/current` (`GET`/`PATCH`), `institutions/current/branches`
  (`GET`/`POST`), `institutions/current/members` (`GET`).
- `guardians/link-code` (`POST`), `guardians/link` (`POST`), `guardians/invites` (`POST`),
  `guardians/invites/accept` (`POST`), `guardians/children` (`GET`), `guardians/links` (`GET`).
- `onboarding/students` (`POST` multipart `file` `.csv`/`.xlsx`), `onboarding/jobs/:jobId` (`GET`),
  `onboarding/jobs/:jobId/report` (`GET` error CSV).

Operator & privacy (Step 5, all under `/api/v1`):

- `PATCH auth/me` — update `fullName`, `dateOfBirth` and `guardianConsent` (required for
  under-18 accounts; completes Google-created profiles).
- `POST operator/impersonate` — platform super admin starts a 30-minute audited session
  (`{ userId, institutionId, reason }` → target-scoped bearer token + banner metadata).
- `POST operator/impersonate/end` — exit an impersonation session (with the impersonation
  token, or admin token + `sessionId`/`institutionId`).
- `GET auth/me` now includes `impersonation` banner data and `dateOfBirth` / `isMinor` /
  `guardianConsentRequired` on `user`.
- Under-18 signup/OTP require `dateOfBirth` (plus `guardianConsent: true`) and unconsented
  minors are rejected with `guardian_consent_required`.

Bulk onboarding jobs are processed by the worker process (`pnpm dev:worker`, BullMQ queue `io`);
run it alongside the API when exercising onboarding outside the verification script. With
`MEDIA_SCAN_MODE=async`, the same worker process also consumes the `media` queue for malware
scans.

Courses, uploads and materials (Phase 2, all under `/api/v1`):

- `academic/sessions` (`GET`/`POST`), `academic/sessions/:id` (`PATCH`) — sessions.
- `courses` (`GET`/`POST`), `courses/:id` (`PATCH`/`DELETE`).
- `sections` (`GET`/`POST`), `sections/:id` (`GET`/`PATCH`/`DELETE`), `sections/:id/staff`
  (`GET`/`POST`), `sections/:id/staff/:userId` (`DELETE`), `sections/:id/enrollments`
  (`GET`/`POST`), `sections/:id/enrollments/:studentUserId` (`PATCH`/`DELETE`).
- `calendar-days` (`GET`/`POST`), `calendar-days/:day` (`DELETE`).
- `uploads` (`POST` start/reserve quota), `uploads/:id` (`GET` progress/scan status, `DELETE`
  abort), `uploads/:id/chunks/:index` (`PUT` raw octet-stream), `uploads/:id/complete` (`POST`),
  `storage/quota` (`GET`).
- `materials` (`GET` list with `sectionId` / `uploadedByMe`, `POST` publish clean upload),
  `materials/:id` (`GET`/`DELETE`), `materials/:id/download` (`GET`, Range/ETag/RFC 5987).

Web UI routes live in `apps/web/src/routes` (start `pnpm dev:web` alongside the API at
http://localhost:4000; `VITE_API_URL` overrides the default `http://localhost:4000/api/v1`):

- `/login`, `/login/otp`, `/signup`, `/auth/callback` — sign-in/signup/OTP/Google/2FA flows.
- `/app` — dashboard, institution membership picker, create-institution form, account summary.
- `/app/institution`, `/app/members`, `/app/profile`, `/app/security` — tenant, member, profile
  and 2FA pages (navigation filtered by the caller's role/scopes).
- `/app/operator` — platform-admin audited impersonation launch (30-minute target session).
- `/app/courses`, `/app/courses/$courseId`, `/app/sections/$sectionId` — courses, academic
  sessions, sections, section staff/enrollments, storage quota, lesson materials and resumable
  upload with per-chunk progress/cancel.
- `/app/materials/$materialId` — secure viewer (inline PDF/image preview, DOCX/PPTX download).
- `/app/library` — teacher library of the materials you uploaded.

Grades (Step 7 acceptance seam, under `/api/v1`):

- `GET grades/report-cards/:studentUserId` — `grade:view` protected report-card read using
  `visibleGradesWhere(subject, now)` inside the tenant RLS transaction. Students/parents only
  see published grades for themselves/linked children; unpublished, future, unknown,
  malformed or out-of-scope targets return `404 report_card_not_found` (no existence leak).
  Full report-card generation/PDF/email arrives in the grading phases.

**Next:** Phase 3 — Video Pipeline & Background Jobs (BullMQ flows, lesson state machine, ffprobe/transcode/HLS, transcript jobs).
Step-by-step detail lives in [`docs/ROADMAP.md`](docs/ROADMAP.md).

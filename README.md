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
- **Docker Desktop** (with Compose v2) for Postgres, Redis, MinIO, Mailpit and the optional services
  > Not installed on the current machine yet — see "Running without Docker" below.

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

### Running without Docker (current machine)

Docker Desktop is not installed here, so `pnpm infra:up`, `pnpm db:migrate` and
`pnpm db:seed` cannot run yet. Everything else works: the API health endpoints, the
web app (SSR), the worker/scheduler bootstrap and all unit tests. Install Docker Desktop
(or point `DATABASE_URL` at any PostgreSQL 17 + pgvector/pg_trgm instance) to continue
with the database steps.

## Current status — Phase 0 complete

- [x] pnpm + Turborepo monorepo with `apps/*` and `packages/*`
- [x] `infra/docker-compose.yml` — core services + optional profiles (docs, scan, ai, rtc, observability)
- [x] `@learnloop/db` — Drizzle setup, `casing: 'snake_case'`, extension migration (`vector`, `pg_trgm`, `pgcrypto`) and initial tenancy + academic migration (14 tables)
- [x] `@learnloop/shared` — permission catalogue, system roles and the spec's role→permission→scope matrix with unit tests
- [x] `@learnloop/server` — NestJS 12 with `main.api.ts`, `main.worker.ts`, `main.scheduler.ts`, Zod-validated env, Helmet, CORS allowlist, cookie parser, Swagger, health endpoints, unit tests
- [x] `@learnloop/web` — TanStack Start landing page consuming `@learnloop/shared` (verified SSR)
- [x] `@learnloop/sandbox-runner` — health-checked skeleton
- [x] ADR template + ADR-0001 (foundation decisions)

**Next:** Phase 1 — Auth, multi-tenancy, RBAC/ABAC, RLS, guardian linking, CSV onboarding.
Step-by-step detail lives in [`docs/ROADMAP.md`](docs/ROADMAP.md).

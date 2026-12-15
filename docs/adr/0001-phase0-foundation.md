# ADR-0001: Phase 0 foundation — workspace, package builds and database conventions

- **Status:** accepted
- **Date:** 2026-12-15
- **Spec reference:** LearnLoop §3 (Tech Stack and Architecture), §13 (Core Data Model), §16.2 (Repository structure)

## Context

The spec fixes the stack (NestJS modular monolith, TanStack Start, PostgreSQL + Drizzle +
pgvector/pg_trgm, Redis/BullMQ) and the repository layout (`apps/*`, `packages/*`, `infra/`,
`docs/adr/`, `tests/*`). It leaves open how the monorepo is orchestrated, how shared TypeScript
packages are consumed by both the CommonJS NestJS server and the ESM/Vite frontend, and how the
database schema evolves.

## Decision

1. **pnpm workspaces + Turborepo.** `pnpm-workspace.yaml` covers `apps/*` and `packages/*`;
   `turbo.json` defines `build`, `typecheck`, `test` (all `dependsOn: ["^build"]`) and persistent
   `dev`. pnpm 12 lifecycle-script approvals are recorded explicitly (`allowBuilds`).
2. **Dual CJS + ESM workspace packages.** `@learnloop/shared` and `@learnloop/db` are built with
   `tsup` into `dist/*.js` (CJS, `require` condition, used by NestJS) and `dist/*.mjs` (ESM, `import`
   condition, used by Vite SSR and tests), with matching `.d.ts`/`.d.mts`.
   *Why:* a tsc-only CJS build crashed TanStack Start's SSR module runner with
   `ReferenceError: exports is not defined`.
3. **NestJS with three entry points in one package.** `apps/server/src/main.api.ts`,
   `main.worker.ts`, `main.scheduler.ts` compile via `nest build` (tsc) to `dist/main.*.js`.
   `AppConfigModule` (Zod-validated env, repo-root `.env`) is shared by all three root modules.
4. **Drizzle conventions.** `casing: 'snake_case'` in both `drizzle.config.ts` and `createDb()`;
   UUID primary keys; `timestamptz` in UTC; every tenant-owned table has `institution_id` as the
   leading column of its composite indexes; enums as `text` + TypeScript union types (cheap to
   evolve, validated by Zod at the edge). Storage quota is stored as `text` to avoid bigint parsing
   pitfalls in JS.
5. **Extensions via migration.** `vector`, `pg_trgm` and `pgcrypto` are created both by the Postgres
   container init script and by the idempotent custom migration `0000_extensions.sql`, so managed
   Postgres providers work too.
6. **`withTenant()` seam from day one.** All tenant-scoped queries are expected to run through a
   transaction that sets `app.institution_id` locally; RLS policies and the `learnloop_app` role
   arrive in Phase 1.
7. **Docker Compose profiles.** Core dev services (postgres, redis, minio + init, mailpit) start by
   default; heavy/phase-specific services sit behind profiles: `docs` (Gotenberg), `scan` (ClamAV),
   `ai` (Ollama, Whisper), `rtc` (LiveKit), `observability` (Jaeger, Prometheus).

## Alternatives considered

| Option | Pros | Cons | Why not |
| --- | --- | --- | --- |
| npm workspaces only | fewer tools | slower, weaker task graph | Turborepo caching + `^build` ordering is useful across 5 packages |
| tsc-only CJS packages | simplest build | breaks Vite SSR as seen in Phase 0 | dual output costs one `tsup.config.ts` per package |
| ESM-only packages | single format | NestJS CJS would depend on `require(esm)` | too fragile for a mixed toolchain |
| Postgres enums | DB-level validation | ALTER TYPE pain, migration friction | text + TS unions validated with Zod |
| All Compose services on by default | one command | ClamAV/Ollama/Whisper/LiveKit are heavy on a laptop | profiles keep the default stack light |

## Consequences

- Positive: `pnpm build`, `pnpm typecheck`, `pnpm test` are green from day one; SSR and NestJS both
  consume shared code without hacks; schema changes are reviewable SQL migrations.
- Negative / trade-offs: packages must be built before apps (handled by Turborepo `^build`, and
  `dev` depends on `^build`); `tsup` emits a non-fatal dts warning for `@learnloop/db` about the
  internal `schema` namespace type, which will be cleaned up when the client surface stabilises.
- Follow-up work: install Docker Desktop on the dev machine; add CI; ADRs for scheduler locking,
  socket catch-up, exam timer policy and sandbox design (Phases 4–7).

## Verification

- `pnpm build` → 5/5 packages succeed (web SSR bundle, NestJS `dist/main.{api,worker,scheduler}.js`).
- `pnpm typecheck` → 7/7 tasks succeed.
- `pnpm test` → 13 unit tests pass (shared permission matrix + server env validation).
- `node dist/main.api.js` → `/api/v1/health/live` and `/api/v1/health/ready` return `200`, `/docs` returns `200`.
- `pnpm --filter @learnloop/web dev` → `/` returns SSR HTML containing shared-package role data.

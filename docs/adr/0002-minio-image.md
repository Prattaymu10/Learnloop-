# ADR-0002: Local S3-compatible object storage image (MinIO via Elestio)

- **Status:** accepted
- **Date:** 2026-12-23
- **Spec reference:** LearnLoop §3.1 (Storage: LocalDisk + S3, MinIO locally), §16.1 (Phase 0 Compose stack)

## Context

The Phase 0 Compose file used the upstream `minio/minio` and `minio/mc` images from Docker Hub.
On first real `docker compose up`, Docker Hub returned:

```
pull access denied for minio/mc, repository does not exist or may require 'docker login'
```

MinIO no longer publishes its community server/client images on Docker Hub (the project moved to
source-only / commercial distribution in 2025). The app only depends on an **S3-compatible API**
behind the `StorageDriver` abstraction (FR-2.1), so the local development service can be any
S3-compatible server; production uses real S3.

## Decision

Use `elestio/minio:latest` for both the `minio` service and the `minio-init` one-shot job.
It is Elestio's verified repackaging of the same MinIO server (`minio version RELEASE.2025-09-07T16-13-09Z`)
and bundles the `mc` client and `curl`, so the existing Compose configuration (ports 9000/9001,
`MINIO_ROOT_USER`/`MINIO_ROOT_PASSWORD`, `mc mb --ignore-existing local/$S3_BUCKET`) works unchanged.

The S3 driver only talks to the endpoint from `S3_ENDPOINT`; swapping this image later
(RustFS, SeaweedFS, real S3, or a pinned MinIO release) requires no application changes.

## Alternatives considered

| Option | Pros | Cons | Why not |
| --- | --- | --- | --- |
| `minio/minio` + `minio/mc` upstream | Official | No longer published on Docker Hub | Pull fails |
| RustFS / SeaweedFS | Actively maintained S3 alternatives | Different env vars, console and ops surface; would need re-testing the init job | More churn than needed now |
| LocalStack / S3Mock | Good AWS API emulation | Heavier / dev-oriented, console not aimed at object browsing | Not a real object store |
| LocalDisk driver only for dev | Zero infra | S3 driver would go untested until deployment | Spec's local stack should exercise the S3 driver |

## Consequences

- Positive: `pnpm infra:up` works; MinIO console and `mc` behave exactly as before; bucket init verified.
- Negative / trade-offs: depends on a third-party mirror of MinIO (`elestio`), pinned only by tag
  `latest`. If Elestio stops publishing, switch to a pinned digest or another S3 server.
- Follow-up work: before Phase 2 closes, pin the image by digest or evaluate swapping to an
  actively maintained S3 server; document the final choice in this ADR.

## Verification

- `docker compose -f infra/docker-compose.yml ps` → `postgres`, `redis`, `minio`, `mailpit` healthy;
  `minio-init` exits 0 with `Bucket created successfully local/learnloop`.
- `pnpm db:migrate` → `Migrations applied.`; `pnpm db:seed` → `Seeded 16 permissions (idempotent).`
- `psql \dt` shows 14 tables; `\dx` shows `vector`, `pg_trgm`, `pgcrypto`.

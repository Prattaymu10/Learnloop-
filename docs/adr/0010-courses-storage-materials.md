# ADR-0010: Courses, storage drivers, resumable uploads, quarantine and lesson materials

- **Status:** accepted
- **Date:** 2026-12-24
- **Spec reference:** LearnLoop §7 Module 2 (content), §14 (security), §15 (chaos/acceptance), Phase 2 roadmap items 1–11
- **Related:** ADR-0003 (RLS baseline), ADR-0006 (permissions and ABAC), ADR-0009 (request context and RLS strategy)

## Context

Phase 2 introduces the first binary content path in LearnLoop: academic structures
(sessions, courses, sections, staff, enrollments, calendar days) and lesson materials
uploaded by teachers. The platform must run locally at $0 with either a local filesystem
or S3-compatible object storage (MinIO locally), survive 4 GB uploads over unreliable
connections, resist malicious files, enforce per-institution storage quotas under
concurrency, and stream downloads efficiently. Every new table is tenant-isolated through
PostgreSQL RLS and every endpoint is permission- and ABAC-protected.

## Decision

### 1. Data model (migration `0010_courses_storage_materials`)

New tenant tables (RLS enabled and forced, tenant policy on `public.current_institution_id()`,
grants to `learnloop_app`):

- `storage_blobs` — one row per content-addressed object per institution:
  `sha256`, `sizeBytes`, `storageKey` (`blobs/ab/cd/<sha256>`), `mimeType`,
  `refCount`, `orphanedAt`, timestamps. Unique on `(institution_id, sha256)`.
- `upload_sessions` — resumable upload session: `context` (`lesson|submission|avatar`),
  optional `sectionId`, `filename`, `mimeType`, `sizeBytes`, `expectedSha256`,
  `chunkSizeBytes`, `totalChunks`, `receivedChunks` (`integer[]` bitmap),
  `status` (`open|completed|aborted|expired`), `driverUploadId`, `expiresAt`.
- `uploads` — one completed upload attempt: points at the upload session, tenant,
  optional section, original filename, detected MIME type, size, SHA-256, status
  (`quarantined|scanning|clean|infected|rejected`), `blobId`, `storageKey` in quarantine,
  scan note/timestamp. Public API views deliberately omit `storageKey`.
- `lesson_materials` — published lesson material: `sectionId`, `uploadId`, `blobId`,
  `uploadedByUserId`, `title`, `description`, original filename, MIME type, size, SHA-256,
  status (`clean|deleted`), timestamps.

`institutions` gains `storage_used_bytes` and `storage_reserved_bytes` (bigint, default 0)
to back quota checks without scanning blobs on every request.

### 2. StorageDriver abstraction

`apps/server/src/storage/storage.types.ts` defines `StorageDriver`:
`putStream`, `getStream(range?)`, `delete`, `move`, `exists`, `stat`, `presignUpload`,
`presignDownload`, `beginChunkedUpload`, `uploadChunk`, `completeChunkedUpload`,
`abortChunkedUpload`, and optional `cleanupTemp`.

- **LocalDiskDriver** (`STORAGE_DRIVER=local`, root resolved relative to the workspace):
  every write streams to a sibling `.tmp-<uuid>`, optionally checks the declared length,
  `fsync`s the file, then atomically renames it to the final key (plus best-effort
  directory fsync). Chunk parts stage under `.parts/<uploadId>/<partNumber>`; completion
  concatenates parts through a SHA-256 transform into the same atomic writer and removes
  the staging directory. Stale `.tmp-*` files and `.parts` directories are removed by
  `cleanupTemp`.
- **S3Driver** (`STORAGE_DRIVER=s3`): AWS SDK v3 against MinIO or any S3-compatible
  endpoint (`S3_ENDPOINT`, `S3_REGION`, keys, bucket, `S3_FORCE_PATH_STYLE`); chunked
  uploads map to `CreateMultipartUpload` / `UploadPart` / `CompleteMultipartUpload`;
  presigned PUT/GET URLs are returned. LocalDisk cannot presign and returns `null`.
- `StorageService` exposes only the configured driver selected by `STORAGE_DRIVER`; no
  runtime code branches on backend except through the interface.

The shared contract harness (`storage-contract.ts`) is run against both drivers in unit
tests (`LocalDiskDriver` and `S3Driver` against MinIO when reachable) and inside the
Phase 2 end-to-end verifier.

### 3. Streaming pipeline and memory budget

`LocalDiskDriver.putStream` hashes on the fly (via the concatenation generator used by
`completeChunkedUpload`), writes a temp file, fsyncs, and renames atomically. No step
buffers the whole object: all streams use Node's default pipeline backpressure.

Benchmark command: `pnpm storage:bench` (`apps/server/src/storage/benchmark-streaming.ts`)
runs N concurrent streams through `LocalDiskDriver.putStream` with hash-on-the-fly and
samples process memory every 50 ms. Measured on 2026-12-24 (Windows, F: drive, Node 24):

- 10 concurrent × 2048 MiB = 20 480 MiB processed in 300.0 s (68.3 MiB/s aggregate)
- baseline RSS 59.1 MiB → peak RSS 64.3 MiB (**growth 5.2 MiB**, budget 512 MiB)
- peak heap 6.5 MiB, peak arrayBuffers 1.1 MiB

Memory therefore stays flat under the roadmap's 10 concurrent 2 GB upload profile.

### 4. Resumable chunked uploads

- `POST /uploads` validates the file name/size against the upload context policy
  (`lesson`: PDF/DOCX/PPTX ≤ 4 GB, `submission`: PDF/DOCX/PNG/JPEG ≤ 1 GB,
  `avatar`: PNG/JPEG/WebP ≤ 5 MiB), atomically reserves `sizeBytes` against the
  institution quota (`UPDATE institutions SET storage_reserved_bytes = ... WHERE
  storage_used_bytes + storage_reserved_bytes + $size <= storage_quota_bytes`, returning
  the row only when it fits), creates the upload session with an 8 MB chunk size
  (`UPLOAD_CHUNK_SIZE_BYTES`), `totalChunks`, 24 h expiry (`UPLOAD_SESSION_TTL_HOURS`),
  and opens a driver chunked upload under `quarantine/...`.
- `PUT /uploads/:id/chunks/:index` accepts raw `application/octet-stream`; the server
  enforces the expected chunk length with a counting transform, stages the part, and
  records the chunk index in `received_chunks` (resumable bitmap). Missing chunks can be
  re-sent after reload; `GET /uploads/:id` reports received/remaining chunks.
- `POST /uploads/:id/complete` verifies all chunks exist, assembles through the driver,
  checks size, optional client `expectedSha256` (mismatch marks upload `rejected` and
  releases the reservation), detects the file type from extension + magic bytes, moves
  the object to a `quarantine/` key, records the `uploads` row in `quarantined`, and
  either scans inline or enqueues the BullMQ `media` job (`MEDIA_SCAN_MODE`).
- `DELETE /uploads/:id` aborts an open session, releases the reservation, and removes
  staged parts/objects.

### 5. Magic-byte allowlist and size limits

Client MIME types are never trusted. `magic-bytes.ts` maps extensions to signatures
(PDF `%PDF-`, OOXML ZIP `PK\x03\x04` pinned by `.docx`/`.pptx` extension, PNG, JPEG,
WebP RIFF/WEBP) and per-context allowlists/size limits. The extension must be allowed
for the context and the head bytes must match; otherwise the upload is rejected as
`unsupported_file_type`. The trusted MIME type comes from the table, not the client.

### 6. Quarantine, ClamAV scanning and promotion

`MediaScanService` scans the quarantined object over TCP using ClamAV's `INSTREAM`
protocol (`CLAMAV_HOST`/`CLAMAV_PORT`). In non-production development/tests, if ClamAV
is unreachable, a streaming EICAR signature check keeps the flow deterministic; in
production an unreachable scanner leaves the upload quarantined (fail closed, never
clean).

- Clean: the object is promoted to content-addressable
  `blobs/ab/cd/<sha256>` (move is idempotent), a `storage_blobs` row is created or its
  `refCount` incremented, the upload becomes `clean`, and the reservation is converted
  to `storage_used_bytes` only when the blob is new (deduplicated content is not charged
  twice; its reservation is released).
- Infected: the object is deleted, the upload is marked `infected`, the reservation is
  released, an audit event is recorded, and the uploading student/teacher receives an
  immediate notification (audit + notification record in this phase; delivery channels
  arrive with the notifications module).

### 7. Content addressing, ref-counting and GC

Blob keys are `blobs/<sha256[0:2]>/<sha256[2:4]>/<sha256>`. Publishing a material points
to a clean upload/blob (`refCount` increments, `orphanedAt` cleared). Deleting a
material soft-deletes it (`status=deleted`), decrements the blob's `refCount` and sets
`orphanedAt` when it reaches zero. `StorageHousekeepingService.cleanupInstitution`
(per-institution hook for the Phase 8 scheduler) expires open upload sessions past 24 h
(releasing reservations and aborting driver uploads), deletes zero-reference blobs past
`BLOB_ORPHAN_GRACE_HOURS` (default 24 h), removes their object and tombstones, clears
`uploads.blobId`, releases `storage_used_bytes`, and removes stale temp files. All GC
steps re-check state under `FOR UPDATE` so concurrent uploads/publications cannot race
with deletion.

### 8. Lesson material downloads

`GET /materials/:id/download` requires `content:view` + section ABAC visibility, supports
`Range` (including suffix/open ranges via the driver), returns `206` with
`Content-Range`, rejects unsatisfiable ranges with `416` plus
`Content-Range: bytes */<size>`, sets a strong `ETag` from SHA-256 and honors
`If-None-Match` with `304`. `Content-Disposition` uses RFC 5987 encoding
(`filename*=UTF-8''...`) so Bangla and other Unicode filenames round-trip correctly,
with `X-Content-Type-Options: nosniff`. `?disposition=inline` is used by the viewer.

### 9. Academic structure and permissions

Courses/sections/sessions/staff/enrollments/calendar days live in `CoursesController` /
`CoursesService`: management requires `course:manage` (institution or section resource);
section visibility uses `visibleSectionsWhere` inside the RLS-scoped transaction;
enrollments enforce capacity and unique active members; staff references existing
institution members. Uploads use `RequirePermission('content:upload', { anyOf:
['content:upload', 'submission:create'] })`; material publishing/release requires
`content:upload` for lesson/avatar contexts and `submission:create` for submissions, with
section policy checks in `MediaService`. List/detail/download use `content:view` with
section ABAC filtering, so students see only materials in sections they can access.

### 10. Web UI

New pages under `/app`:

- `/app/courses` — course list/create, academic sessions (create/activate), visible
  sections, storage quota usage/reserved/available with a progress bar.
- `/app/courses/$courseId` — edit/delete course, list sections, create section with
  session/branch/capacity.
- `/app/sections/$sectionId` — section details, lesson material list, resumable upload
  form with per-chunk progress and cancel, download/delete, staff and enrollment
  management for managers, quota strip.
- `/app/materials/$materialId` — secure viewer (inline PDF/image preview; DOCX/PPTX
  download fallback) with metadata and download.
- `/app/library` — teacher library listing materials uploaded by the caller across
  visible sections, with download/delete and quota summary.

`apps/web/src/lib/materials.ts` implements the chunked uploader (start session → PUT
8 MB chunks with XHR upload progress → complete → poll scan status → publish material)
and streamed download helper. Navigation derives the new entries from `content:view` /
`content:upload`.

## Consequences

- Positive: storage backend is swappable by config; memory is flat for multi-GB
  concurrent uploads; resumable uploads work on flaky connections; malicious content is
  blocked before publication; quotas are race-safe; deduplicated blobs are free; RLS
  covers the new tables; the web UI exposes the full teacher flow.
- Trade-offs: local disk uses `.parts` staging and therefore roughly 2× transient disk
  space during completion; chunk data is written once per part and once on assembly;
  ClamAV's availability is required for promotion in production (availability = fail
  closed); GC runs via the housekeeping hook and is not yet scheduled until Phase 8.
- Verification: `pnpm db:verify-rls` → 35 checks (all tenant tables including Phase 2);
  `pnpm phase2:verify` → 147 checks, 0 skipped (courses/sections/staff/enrollments/
  calendar, uploads/quarantine/dedupe/GC/abort/expiry/quota race, Range/ETag/416/RFC 5987
  Bangla filenames, cross-tenant RLS, LocalDisk + S3/MinIO storage contract, async
  worker scan); 164 server unit tests in 19 files incl. magic-byte table, filenames,
  local/S3 contract drivers; full acceptance verifier updated with the Phase 2 tables.
- Benchmark: `pnpm storage:bench` → 10 × 2 GiB, peak RSS growth 5.2 MiB (PASS).

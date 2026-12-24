# ADR-0011: Video pipeline, BullMQ flows and protected HLS playback

- **Status:** accepted
- **Date:** 2026-12-24
- **Spec reference:** LearnLoop §7 Modules 2–3, §14 (security), §15 (chaos/acceptance), Phase 3 roadmap items 1–10
- **Related:** ADR-0003 (RLS baseline), ADR-0006 (permissions and ABAC), ADR-0010 (courses, storage drivers and resumable uploads)

## Context

Phase 3 turns the Phase 2 resumable upload into a video learning pipeline: a teacher
uploads an MP4/MOV/MKV, the file stays quarantined until scanned, then moves through
probe → GOP-aligned chunked transcode (240p/360p/720p/1080p, never upscaling) →
progressive HLS publication (`playable` at 360p before all renditions finish) →
thumbnails/sprite → audio extraction → Whisper captions → `ready`. Playback must be
protected (enrolment/ABAC checked by the API, short-lived signed URLs, optional
AES-128) and long jobs must be idempotent, observable, resumable after a worker crash,
tenant-fair, and operable by staff through a "Processing issues" page. Everything must
run locally at $0 with self-hosted FFmpeg and Whisper.

## Decision

### 1. Data model (migration `0011_video_pipeline`)

New tenant tables, RLS forced with the same fail-closed tenant policy and grants to
`learnloop_app`:

- `media_assets` — one per uploaded source: institution, optional section/upload/blob,
  original filename, size, detected MIME, duration/dimensions/codecs/bitrate, keyframe
  timestamps, planning settings (`chunk_seconds`, target `renditions`), status
  (`pending|probing|probed|failed`), error fields.
- `lessons` — the video lesson row: section, title/description, creator, `assetId`,
  `blobId` (ref-counted clean source), state machine
  `uploading → quarantined → processing → playable → ready | failed | infected`,
  `processingStage`/`processingPercent`, `hlsMasterKey`, poster/sprite keys,
  `spriteMeta` (`columns`, `rows`, `frameCount`, `tileWidth`, `tileHeight`,
  `intervalSeconds`, `durationSeconds`), `durationSeconds`, error fields and timestamps
  (`playableAt`, `readyAt`, `failedAt`, `discardedAt`, `deletedAt`).
- `media_renditions` — one row per planned rendition (`240p|360p|720p|1080p`): width,
  height, bitrate, bandwith, status, `playlistKey`, AES key encrypted at rest
  (`encryption_key_encrypted`, `v1.` AES-256-GCM via `CryptoService`), error fields.
- `transcode_chunks` — one row per `(rendition, chunkIndex)`: GOP-aligned start/end ms,
  status (`pending|processing|ready|failed`), attempts, progress, `storageKey` (chunk
  playlist), error fields, `readyAt`. Unique on `(lesson_id, rendition, chunk_index)`.
- `transcripts` — one row per language: status/provider/model/language, VTT storage key,
  plain text, JSON segments, error fields.

Uploads linked to a lesson are connected through an inverted dependency
(`MediaLifecycleRegistry` in `apps/server/src/media/media-lifecycle.ts`): the media
module emits `quarantined|clean|infected|rejected` upload lifecycle events and the video
module subscribes, so `MediaModule` and `VideoModule` do not import each other. Video
uploads are validated by the Phase 2 magic-byte table (ISO BMFF `ftyp` for MP4/MOV,
EBML header for MKV) and the `lesson` upload context now accepts MP4/MOV/MKV up to 4 GiB.

### 2. Queues and flows

`VideoQueueService` registers the seven platform queues (`media`, `transcribe`,
`grading`, `ai`, `pdf`, `notify`, `io`). Phase 3 uses `media` for CPU-bound scanning and
video work (concurrency `MEDIA_WORKER_CONCURRENCY`, 1–2 per worker), `transcribe` for
ASR and `io` for non-CPU jobs. A single `VideoWorker` consumed from `WorkerModule` handles
the unified `media` queue (quarantine scan jobs plus video jobs) and the `transcribe`
queue; the Phase 2 scan-only worker registration was replaced by it.

The lesson pipeline is a set of parent/child BullMQ flows:

- After a clean upload the lifecycle listener transitions the lesson and enqueues the
  `probe-lesson` flow root (`probe-{assetId}`).
- `probe` runs `ffprobe` (duration, streams, codecs, dimensions, keyframes), plans
  renditions (only rungs whose height ≤ source height, so a 720p source plans
  240p/360p/720p), computes GOP-aligned boundaries (`HLS_CHUNK_SECONDS`, default 120 s)
  and upserts chunk/rendition rows idempotently (`ON CONFLICT DO NOTHING/UPDATE`).
- The probe job's children are `finalize-rendition` jobs (one per rendition),
  each with `transcode-chunk` children (`transcode-{assetId}-{chunk}-{rendition}`),
  plus `poster`, `sprite`, `extract-audio` → `transcribe-lesson` children; a final
  `finalize-lesson` parent waits for them all and assembles the master playlist,
  marks the lesson `ready` and records the audit event.
- The progressive rendition (`360p`, or the highest ≤ 360p rung when 360p is not
  eligible) is created with `priority` one higher (lower number) than other jobs via
  `planPriorityFor` so its chunks run first; `finalize-rendition` publishes the
  rendition playlist, and when the progressive rung completes the lesson becomes
  `playable` immediately while other renditions/captions continue.

BullMQ job IDs may not contain `:`. The logical idempotency keys keep colons
(`transcode:{assetId}:{chunk}:{rendition}`, `probe:{assetId}`,
`finalize-rendition:{assetId}:{rendition}`, etc.); queue job IDs are derived by replacing
`:` with `-`. Chunk jobs are deterministic and idempotent: a job checks the
`transcode_chunks` row and returns immediately when it is already `ready`, so retries,
duplicate enqueues and worker crashes never redo committed work. `removeLessonJobs`
clears waiting/delayed/failed/completed/waiting-children/prioritized jobs before a
retry.

### 3. State machine and lifecycle integration

`uploading` is created by `POST /lessons` together with a Phase 2 resumable upload
session (`context: lesson`, 8 MB chunks). `POST /uploads/:id/complete` with async scan
enqueues the media scan job; the registry emits `quarantined` (lesson → `quarantined`),
`clean` (lesson → `processing` and probe flow enqueue), `infected` (lesson → `infected`,
audited, source never becomes a blob) and `rejected` (lesson → `failed`). `failed` is
terminal until an admin retries or discards; `infected` can never be played. Students
only see `playable`/`ready` lessons through `visibleSectionsWhere`.

### 4. Chunked transcode, temp prefix and publication

Each chunk job:

1. Materializes the clean source blob from storage into a per-blob temp cache
   (`os.tmpdir()/learnloop-media-cache/<blobId>/source.<ext>`), validating with `stat()`
   rather than reading into memory; an in-process/Redis lease guards concurrent downloads.
2. Runs FFmpeg (`FfmpegRunner`) with `-ss/-t` over the chunk range, `-force_key_frames`
   aligned to `HLS_SEGMENT_SECONDS`, `-progress pipe:1 -nostats`, scaling to the
   rendition dimensions, H.264/AAC, VOD HLS with `independent_segments`. Optional
   AES-128 uses `-hls_key_info_file` with a random 16-byte key per rendition (stored
   encrypted in `media_renditions`) and a deterministic per-chunk IV derived from
   SHA-256; the key info file carries the hex IV **without** the `0x` prefix (FFmpeg
   writes `IV=0x...` into the playlist itself).
3. Validates every segment referenced by the generated playlist exists and is non-empty
   before uploading, uploads segment files and the chunk playlist to the temporary
   `tmp/media/<institution>/<lesson>/<attempt>` prefix, then commits each object by
   moving/deleting to its final key (`lessons/...`). On failure, uploaded temp keys are
   deleted. FFmpeg is also treated as failed when it exits 0 but printed a
   task/mux/crypto error (the local Windows build can exit 0 after a muxer error with a
   truncated playlist).

`finalize-rendition` assembles the chunk playlists (rewriting segment names to the
final kebab names and adjusting `MEDIA-SEQUENCE`/`TARGETDURATION`, preserving
`EXT-X-KEY` and `EXT-X-DISCONTINUITY` progressively) and calls `assembleRenditionPlaylist`
with `complete=false` while chunks remain or `complete=true` at the end; publication is
idempotent and marks the rendition `ready` and the lesson `playable` once the
progressive rung is published. `finalize-lesson` writes the master playlist with
`#EXT-X-STREAM-INF` entries (`BANDWIDTH`, `RESOLUTION`, `NAME`), marks the asset probed,
lesson `ready` at 100%, records audit events, and cleans up the source cache and the
extracted audio object.

### 5. Artifacts, thumbnails, captions

- Poster: FFmpeg frame at ~10% of duration (or 0 s), JPEG `lessons/<inst>/<lesson>/poster.jpg`.
- Seek-preview sprite: up to `HLS_SPRITE_MAX_FRAMES` frames sampled evenly across the
  duration, tiled with `tile=NxM` into `lessons/<inst>/<lesson>/sprite.jpg`; metadata
  (columns, rows, tile size, frame interval, duration) is stored in `lessons.sprite_meta`
  and returned by playback.
- Audio extraction: `extract-audio` runs FFmpeg to 16 kHz mono WAV at
  `lessons/<inst>/<lesson>/audio.wav`, then `transcribe-lesson` posts it to the Whisper
  webservice (`WHISPER_URL`, default `http://localhost:9010` from the compose `ai`
  profile) with `model`/`language`/`response_format=vtt`, parses/stores segments and
  writes `lessons/<inst>/<lesson>/captions.<lang>.vtt`, marking the transcript `ready`.
  The extracted WAV is deleted after transcription. When Whisper is unreachable in
  non-production, a deterministic `dev-fallback` transcript/provider is produced (with
  a clear "development fallback" cue) so local flows remain complete; in production the
  job fails and is retried/failed permanently according to the error classification.

### 6. Idempotency, errors, retries and processing issues

`PermanentVideoError` (name `UnrecoverableError`) covers invalid media, missing video
stream, no eligible renditions, unsupported source and corrupt/unreadable files.
`RetryableVideoError` covers FFmpeg/IO/storage/ASR transient failures. Worker attempts
are bounded by `VIDEO_PIPELINE_ATTEMPTS` with exponential backoff plus jitter
(`VIDEO_JOB_BACKOFF_MS`, `VIDEO_JOB_BACKOFF_JITTER`) and the queues' lock/stalled settings
(`MEDIA_JOB_LOCK_MS`, `MEDIA_STALLED_INTERVAL_MS`). Failed permanent work marks the
chunk/rendition/lesson/transcript `failed` with a stable error code and writes an audit
event; `VideoWorker.onFailed` persists terminal failures and leaves partial chunks
`ready` so retries are incremental.

`GET /admin/video/issues` (permission `content:upload`; owner/admin see all lessons,
teachers see their own sections, TAs their assigned sections, enforced by section ABAC)
lists failed lessons/chunks/renditions/transcripts with chunk counts and failed
rendition names, `retryable` when a clean source blob remains. `POST
/admin/video/issues/:lessonId/retry` re-enqueues idempotently after clearing old jobs:
renditions reset to pending, only `failed|processing` chunks reset to pending (committed
`ready` chunks keep attempts/readyAt/storageKey untouched), the lesson returns to
`processing` and the probe flow runs again, skipping unchanged work. `POST .../discard`
cancels jobs, deletes produced arrangements, decrements the source blob ref-count
(orphaning at zero), marks the lesson failed/discarded/deleted with the blob detached,
and audits both actions.

### 7. Protected HLS playback

`GET /lessons/:id/playback` requires `content:view` and runs `PolicyService.can` for the
lesson's section/enrolment before issuing a short-lived HMAC playback token
(`lid.iid.uid.exp`, TTL `HLS_PLAYBACK_TOKEN_TTL_SECONDS`) and signed entry paths. The
master, rendition, chunk playlist, segment, key, caption, poster and sprite routes
stream from the API without exposing raw storage keys to the browser:

- Playlist routes (`master.m3u8`, `:rendition/index.m3u8`, chunk playlists) verify the
  playback token for the lesson/institution and rewrite every variant/segment/key URI to
  a signed URL (`exp` + `sig`, HMAC with `HLS_SIGNING_SECRET`, TTLs
  `HLS_PLAYLIST_URL_TTL_SECONDS` / `HLS_SEGMENT_URL_TTL_SECONDS`) carrying the playback
  token forward.
- Segment/key/caption/poster/sprite routes verify the per-object signature and resolve
  the object relative to its playlist URL; keys are returned decrypted (16 raw bytes)
  and captions as `text/vtt`. Tampered/missing signatures return 403; missing/bad
  playback tokens return 401. `HLS_ENCRYPTION=aes128` enables level-2 AES-128.

### 8. Progress events, fairness and child-process discipline

- `VideoProgressService` publishes `{stage, percent}` progress to Redis
  (`video:progress:<lessonId>` latest + capped event list) throttled to at most 4 per
  second (250 ms throttle key per lesson) and mirrors stage/percent onto `lessons` and
  chunks; `GET /lessons/:id/progress` returns status/stage/percent/errors, latest/events,
  per-rendition/chunk summaries and transcripts. The WebSocket delivery layer is owned by
  Phase 6; the same Redis payload is ready to be relayed over sockets without changing
  the pipeline.
- Tenant fairness: `TenantConcurrencyLimiter` uses per-tenant Redis leases
  (`TENANT_TRANSCODE_CONCURRENCY`, default 2) around transcode chunks; plan priority
  raises the progressive rung's job priority; queue priorities come from the
  institution's plan.
- `FfmpegRunner` spawns FFmpeg/ffprobe with `shell: false` and configured paths
  (`FFMPEG_PATH`/`FFPROBE_PATH`), captures stderr into a bounded tail, parses
  `-progress pipe:1` output for `out_time_us`/`out_time_ms`/`out_time`, enforces
  `FFMPEG_PROBE_TIMEOUT_MS` / `FFMPEG_TRANSCODE_TIMEOUT_MS` / `FFMPEG_IO_TIMEOUT_MS`, and
  kills the process cleanly (SIGTERM then SIGKILL fallback) on timeout, abort signal or
  worker shutdown; errors include the captured stderr tail. Local development resolves
  static FFmpeg builds under `infra/data/tools/ffmpeg/` (gitignored) automatically when
  present.

### 9. Web UI

- Teacher/section page `/app/sections/$sectionId`: "Video lessons" panel lists lessons
  with status pills and live progress bars, and an upload form (MP4/MOV/MKV, title,
  description) that creates the lesson, uploads missing chunks with per-chunk progress
  and cancel, completes the upload and polls scan/progress.
- Student/teacher player `/app/lessons/$lessonId`: polls progress until terminal,
  requests a signed playback session, dynamically loads `hls.js` against the signed
  master URL, renders caption tracks, and lists renditions/transcript/progress events;
  falls back to native HLS where supported.
- `/app/video-issues`: staff processing issues page with retry/discard actions, gated on
  `content:upload`; navigation adds it for uploaders.

### 10. Environment keys

`FFMPEG_PATH`, `FFPROBE_PATH`, `HLS_CHUNK_SECONDS`, `HLS_SEGMENT_SECONDS`,
`HLS_RENDITIONS`, `HLS_ENCRYPTION`, `HLS_SIGNING_SECRET` (placeholder guarded in
production), `HLS_PLAYBACK_TOKEN_TTL_SECONDS`, `HLS_PLAYLIST_URL_TTL_SECONDS`,
`HLS_SEGMENT_URL_TTL_SECONDS`, `HLS_SPRITE_MAX_FRAMES`, `FFMPEG_PROBE_TIMEOUT_MS`,
`FFMPEG_TRANSCODE_TIMEOUT_MS`, `FFMPEG_IO_TIMEOUT_MS`, `WHISPER_URL`, `WHISPER_MODEL`,
`WHISPER_LANGUAGE`, `WHISPER_TIMEOUT_MS`, `MEDIA_WORKER_CONCURRENCY`,
`IO_WORKER_CONCURRENCY`, `TENANT_TRANSCODE_CONCURRENCY`, `VIDEO_PIPELINE_ATTEMPTS`,
`VIDEO_JOB_BACKOFF_MS`, `VIDEO_JOB_BACKOFF_JITTER`, `MEDIA_JOB_LOCK_MS`,
`MEDIA_STALLED_INTERVAL_MS`.

## Consequences

- Positive: uploads remain resumable and quarantined; the pipeline is idempotent down to
  chunk level, so a worker killed mid-transcode only redoes unfinished chunks (verified
  by simulating a failure after 8/9 chunks and retrying: 8 committed chunks unchanged,
  1 redone); progressive 360p playback is exposed before the full pipeline completes;
  signed playback never exposes storage keys; AES-128 keys are encrypted at rest;
  captions, poster and seek sprite are produced end-to-end; processing issues are
  operable by owners/admins and the section's teachers; RLS covers all five new tables.
- Trade-offs / known limits: `cleanupTempPrefix` is a best-effort no-op for local/S3
  because there is no list API; temp keys under `tmp/media/...` are moved/deleted on
  commit or failure, and S3 deployments should configure a lifecycle rule on `tmp/`.
  Realtime socket delivery of progress is deferred to Phase 6; Phase 3 exposes the
  throttled Redis stream plus REST polling. The Whisper fallback transcript is
  deterministic placeholder text in non-production only; production fails closed and
  retries. The `pnpm phase3:verify` slice uses a generated 8-second 720p fixture (with
  `HLS_CHUNK_SECONDS=3`, `HLS_ENCRYPTION=aes128`) to keep local verification fast;
  the 1-hour-in-10-minutes target is an architecture goal (GOP-aligned parallel chunks,
  2 concurrent media jobs per worker, progressive publication), not a wall-clock
  measurement in the verifier. The Windows FFmpeg build sometimes exits 0 after a muxer
  error; `FfmpegRunner` treats logged FFmpeg errors as failures and the chunk job
  validates segment existence before commit.
- Verification: `pnpm db:verify-rls` → **50 checks** covering the 5 Phase 3 tables alongside all
  Phase 0-2 tables; `pnpm phase3:verify` → **73 checks, 0 skipped** (real FFmpeg fixture
  generation, resumable upload, async quarantine scan, progressive `playable` at 360p
  and `ready` at 100%, 3 renditions / 9 GOP-aligned chunks, temp prefix cleanliness,
  encrypted AES keys, signed master/variant/segment/key/caption/poster/sprite fetches,
  tamper and expiry/unsigned rejection, enrolment/tenant denial, admin issues/retry
  resuming only failed chunk, corrupt probe failure + retry + discard with blob
  ref-count release, EICAR infected lesson, API tenant boundary and RLS no-context
  checks); server unit tests (20 files, 192 tests) cover pure helpers, signing, state
  machine, error classification, backoff/jitter, job id translation and magic bytes.

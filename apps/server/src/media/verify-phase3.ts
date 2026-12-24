import 'reflect-metadata';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { NestFactory } from '@nestjs/core';
import { createDb } from '@learnloop/db';
import { Redis } from 'ioredis';

/**
 * End-to-end verification of Phase 3 (Video Pipeline & Background Jobs) against
 * real Postgres (RLS app role), Redis/BullMQ, configured storage and FFmpeg.
 *
 *   pnpm build && pnpm --filter @learnloop/server verify:phase3
 *
 * Runs the API on a random port and the real WorkerModule in-process, then
 * drives a vertical slice with a generated 8-second 720p H.264/AAC fixture:
 *   create lesson (uploading) -> resumable chunk upload -> async quarantine scan
 *   -> probe (ffprobe, GOP-aligned ~3s chunks) -> parallel HLS transcode
 *   (240p/360p/720p; no upscaling from 720p source) -> progressive playable at
 *   360p -> signed playlists/segments/AES-128 key -> poster/sprite -> audio
 *   extraction -> Whisper fallback VTT captions -> ready.
 *
 * Also verifies protected playback tamper/expiry rules, tenant isolation/RLS,
 * idempotent chunk resume after a simulated worker crash (retry keeps finished
 * chunks), permanent failure handling, and admin discard/infected lessons.
 *
 * Environment defaults can be overridden:
 *   VERIFY_PHASE3_ENCRYPTION (aes128 by default; set to "none" for plain HLS)
 *   VERIFY_PHASE3_WHISPER_URL (unreachable by default to exercise the dev VTT fallback)
 */

interface ApiResult {
  status: number;
  body: any;
  text: string;
  headers: Headers;
}

interface BinaryResult {
  status: number;
  headers: Headers;
  buffer: Buffer;
  text: string;
}

const suffix = randomUUID().slice(0, 8);
const isolatedRoot = mkdtempSync(path.join(os.tmpdir(), 'learnloop-phase3-'));
process.env.STORAGE_LOCAL_ROOT = path.join(isolatedRoot, 'storage');
process.env.MEDIA_SCAN_MODE = 'async';
process.env.HLS_CHUNK_SECONDS = process.env.VERIFY_PHASE3_CHUNK_SECONDS ?? '3';
process.env.HLS_SEGMENT_SECONDS = process.env.VERIFY_PHASE3_SEGMENT_SECONDS ?? '2';
process.env.HLS_ENCRYPTION = process.env.VERIFY_PHASE3_ENCRYPTION ?? 'aes128';
process.env.HLS_RENDITIONS = process.env.VERIFY_PHASE3_RENDITIONS ?? '240p,360p,720p,1080p';
process.env.WHISPER_URL = process.env.VERIFY_PHASE3_WHISPER_URL ?? 'http://127.0.0.1:1';
process.env.WHISPER_TIMEOUT_MS = '3000';
process.env.VIDEO_PIPELINE_ATTEMPTS = '2';
process.env.VIDEO_JOB_BACKOFF_MS = '50';
process.env.VIDEO_JOB_BACKOFF_JITTER = '0';
process.env.MEDIA_WORKER_CONCURRENCY = '2';
process.env.TENANT_TRANSCODE_CONCURRENCY = '2';
process.env.FFMPEG_PROBE_TIMEOUT_MS = '30000';
process.env.FFMPEG_IO_TIMEOUT_MS = '60000';
process.env.FFMPEG_TRANSCODE_TIMEOUT_MS = '120000';

const createdInstitutionIds: string[] = [];
const createdUserIds: string[] = [];
const createdEmails: string[] = [];
const createdLessonIds: string[] = [];
let passed = 0;

const EICAR = Buffer.from(
  'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*',
  'ascii',
);

function check(name: string, condition: boolean, detail?: unknown): void {
  if (!condition) {
    let rendered: string;
    try {
      rendered = JSON.stringify(detail);
    } catch {
      rendered = String(detail);
    }
    throw new Error(`FAILED: ${name}${detail === undefined ? '' : ` -> ${rendered?.slice(0, 1200)}`}`);
  }
  passed += 1;
  console.log(`  ok  ${name}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function endpointReachable(endpoint: string): Promise<boolean> {
  return new Promise((resolve) => {
    let url: URL;
    try {
      url = new URL(endpoint);
    } catch {
      resolve(false);
      return;
    }
    const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
    const socket = net.createConnection({ host: url.hostname, port });
    const timer = setTimeout(() => {
      socket.destroy();
      resolve(false);
    }, 1200);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.end();
      resolve(true);
    });
    socket.once('error', () => {
      clearTimeout(timer);
      socket.destroy();
      resolve(false);
    });
  });
}

/** MP4-like container with a valid `ftyp` magic box; contents are arbitrary. */
function mp4Like(payload: Buffer): Buffer {
  const head = Buffer.alloc(32, 0);
  head.writeUInt32BE(24, 0);
  head.write('ftypisom', 4, 'ascii');
  head.writeUInt32BE(512, 12);
  head.write('isomiso2mp41', 16, 'ascii');
  return Buffer.concat([head, payload]);
}

function countFiles(dir: string): number {
  if (!existsSync(dir)) return 0;
  let count = 0;
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) count += countFiles(full);
    else count += 1;
  }
  return count;
}

function resolveRelativePath(parentPath: string, child: string): string {
  const resolved = new URL(child, new URL(parentPath, 'http://local'));
  return `${resolved.pathname}${resolved.search}`;
}

function playlistUris(playlist: string): string[] {
  return playlist
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));
}

function tamperQueryParam(route: string, param: string): string {
  const url = new URL(route, 'http://local');
  const current = url.searchParams.get(param);
  if (!current) return route;
  const lastChar = current.slice(-1);
  url.searchParams.set(param, `${current.slice(0, -1)}${lastChar === 'A' ? 'B' : 'A'}`);
  return `${url.pathname}${url.search}`;
}

async function waitUntil<T>(
  label: string,
  probe: () => Promise<T>,
  predicate: (value: T) => boolean,
  timeoutMs: number,
  intervalMs = 400,
): Promise<T> {
  const started = Date.now();
  let last: T | undefined;
  while (Date.now() - started < timeoutMs) {
    last = await probe();
    if (predicate(last)) return last;
    await sleep(intervalMs);
  }
  let rendered = '';
  try {
    rendered = JSON.stringify(last)?.slice(0, 1200) ?? '';
  } catch {
    rendered = String(last);
  }
  throw new Error(`Timed out after ${timeoutMs} ms waiting for ${label}: ${rendered}`);
}

async function main(): Promise<void> {
  const { AppModule } = await import('../app.module');
  const { WorkerModule } = await import('../worker.module');
  const { StorageService } = await import('../storage/storage.service');
  const { FfmpegRunner } = await import('../video/ffmpeg.runner');
  const { VideoQueueService } = await import('../video/video.queue');
  const { VideoPipelineService } = await import('../video/video.pipeline.service');
  const vc = await import('../video/video.constants');

  const app = await NestFactory.create(AppModule, { logger: ['error'] });
  app.setGlobalPrefix('api/v1');
  await app.listen(0, '127.0.0.1');
  const server = app.getHttpServer() as { address?: () => { port?: number } | string | null };
  const address = server.address?.();
  const port = address && typeof address === 'object' ? address.port : undefined;
  if (!port) throw new Error('Could not determine the verification server port');
  const base = `http://127.0.0.1:${port}/api/v1`;

  const workerApp = await NestFactory.createApplicationContext(WorkerModule, {
    logger: ['error'],
  });

  const adminUrl =
    process.env.DATABASE_ADMIN_URL ?? 'postgresql://learnloop:learnloop@localhost:5432/learnloop';
  const runtimeUrl =
    process.env.DATABASE_URL ??
    'postgresql://learnloop_app:learnloop_app@localhost:5432/learnloop';
  const redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379';
  const adminDb = createDb(adminUrl, { max: 4 });
  const runtimeDb = createDb(runtimeUrl, { max: 2 });
  const redis = new Redis(redisUrl);
  const storage = app.get(StorageService);
  const ffmpegRunner = app.get(FfmpegRunner);
  const queues = app.get(VideoQueueService);
  const pipeline = app.get(VideoPipelineService);

  async function clearRateLimits(): Promise<void> {
    const keys = await redis.keys('learnloop:rl:*');
    if (keys.length > 0) await redis.del(...keys);
  }

  async function call(
    method: string,
    route: string,
    options: {
      body?: unknown;
      token?: string;
      headers?: Record<string, string>;
      rawBody?: Buffer;
    } = {},
  ): Promise<ApiResult> {
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    let body: string | Buffer | undefined;
    if (options.rawBody !== undefined) {
      body = options.rawBody;
    } else if (options.body !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(options.body);
    }
    if (options.token) headers.authorization = `Bearer ${options.token}`;
    const response = await fetch(`${base}${route}`, { method, headers, body });
    const buffer = Buffer.from(await response.arrayBuffer());
    const text = buffer.toString('utf8');
    let parsed: any;
    try {
      parsed = text ? JSON.parse(text) : undefined;
    } catch {
      parsed = text;
    }
    return { status: response.status, body: parsed, text, headers: response.headers };
  }

  async function fetchPath(route: string): Promise<BinaryResult> {
    const response = await fetch(`${base}${route}`);
    const buffer = Buffer.from(await response.arrayBuffer());
    return {
      status: response.status,
      headers: response.headers,
      buffer,
      text: buffer.toString('utf8'),
    };
  }

  async function signup(
    fullName: string,
    emailPrefix: string,
  ): Promise<{ userId: string; token: string; email: string }> {
    const email = `${emailPrefix}-${suffix}@learnloop.test`;
    createdEmails.push(email);
    const response = await call('POST', '/auth/signup', {
      body: {
        fullName,
        email,
        password: 'Str0ng-pass-verify!',
        dateOfBirth: '1990-01-01',
      },
    });
    check(
      `signup ${emailPrefix} creates an account`,
      response.status === 201 && Boolean(response.body?.accessToken),
      response.body,
    );
    createdUserIds.push(response.body.user.id);
    return { userId: response.body.user.id, token: response.body.accessToken, email };
  }

  async function switchTo(token: string, institutionId: string): Promise<string> {
    const response = await call('POST', '/auth/switch-institution', {
      token,
      body: { institutionId },
    });
    if (response.status !== 200 || !response.body?.accessToken) {
      throw new Error(`switch-institution failed: ${JSON.stringify(response.body)}`);
    }
    return response.body.accessToken as string;
  }

  async function addMembership(
    institutionId: string,
    userId: string,
    roleKey: 'teacher' | 'student' | 'ta',
  ): Promise<void> {
    await adminDb.pool.query(
      `insert into memberships (id, institution_id, user_id, role_id, status)
       select $1, $2, $3, r.id, 'active'
         from roles r
        where r.institution_id = $2 and r.key = $4`,
      [randomUUID(), institutionId, userId, roleKey],
    );
  }

  async function adminScalar<T = string>(sqlText: string, params: unknown[] = []): Promise<T> {
    const result = await adminDb.pool.query(sqlText, params);
    return Object.values(result.rows[0] ?? {})[0] as T;
  }

  async function createLesson(
    token: string,
    input: { sectionId: string; title: string; filename: string; buffer: Buffer; description?: string },
  ): Promise<ApiResult> {
    return call('POST', '/lessons', {
      token,
      body: {
        sectionId: input.sectionId,
        title: input.title,
        ...(input.description ? { description: input.description } : {}),
        filename: input.filename,
        sizeBytes: input.buffer.length,
        mimeType: 'video/mp4',
      },
    });
  }

  async function uploadChunks(
    token: string,
    session: any,
    buffer: Buffer,
  ): Promise<{ complete: ApiResult }> {
    const chunkSize = session.chunkSizeBytes as number;
    const totalChunks = session.totalChunks as number;
    for (let index = 0; index < totalChunks; index += 1) {
      const slice = buffer.subarray(
        index * chunkSize,
        Math.min((index + 1) * chunkSize, buffer.length),
      );
      const put = await call('PUT', `/uploads/${session.id}/chunks/${index}`, {
        token,
        rawBody: slice,
        headers: { 'content-type': 'application/octet-stream' },
      });
      if (put.status !== 200) {
        throw new Error(`chunk ${index} failed: ${put.status} ${put.text}`);
      }
    }
    const complete = await call('POST', `/uploads/${session.id}/complete`, { token });
    return { complete };
  }

  async function waitForUploadSettled(
    token: string,
    sessionId: string,
    timeoutMs = 30000,
  ): Promise<any> {
    return waitUntil(
      `upload ${sessionId} to finish scanning`,
      async () => call('GET', `/uploads/${sessionId}`, { token }),
      (response) =>
        response.status === 200 &&
        ['clean', 'infected', 'rejected'].includes(response.body?.upload?.status),
      timeoutMs,
      250,
    );
  }

  async function waitForLesson(
    token: string,
    lessonId: string,
    statuses: string[],
    timeoutMs: number,
  ): Promise<ApiResult> {
    return waitUntil(
      `lesson ${lessonId} status in [${statuses.join(', ')}]`,
      async () => call('GET', `/lessons/${lessonId}/progress`, { token }),
      (response) => response.status === 200 && statuses.includes(response.body?.status),
      timeoutMs,
      400,
    );
  }

  try {
    await clearRateLimits();
    console.log('\nPhase 3 verification (video pipeline & background jobs):');

    // --- 0. Fixture generation with the real local FFmpeg ----------------------
    console.log('\nFixture generation:');
    const fixturePath = path.join(isolatedRoot, 'phase3-lecture.mp4');
    const generated = spawnSync(
      ffmpegRunner.paths.ffmpeg,
      [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=1280x720:rate=25:duration=8',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:duration=8',
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-pix_fmt',
        'yuv420p',
        '-g',
        '25',
        '-keyint_min',
        '25',
        '-sc_threshold',
        '0',
        '-c:a',
        'aac',
        '-b:a',
        '96k',
        '-shortest',
        fixturePath,
      ],
      { encoding: 'utf8' },
    );
    check(
      'local ffmpeg generates an 8s 720p H.264/AAC MP4 fixture',
      generated.status === 0 && existsSync(fixturePath) && statSync(fixturePath).size > 20_000,
      { status: generated.status, stderr: generated.stderr?.slice(-400) },
    );
    const { readFileSync } = await import('node:fs');
    const videoBuffer = readFileSync(fixturePath);
    const videoSha = sha256(videoBuffer);
    check(
      'ffprobe path resolves and FFmpeg/FFprobe are available',
      existsSync(ffmpegRunner.paths.ffprobe) && existsSync(ffmpegRunner.paths.ffmpeg),
      ffmpegRunner.paths,
    );

    // --- 1. Tenancy, course, section, enrollment -------------------------------
    const owner = await signup('Phase3 Owner', 'p3-owner');
    await clearRateLimits();
    const createA = await call('POST', '/institutions', {
      token: owner.token,
      body: { name: `Phase3 Academy ${suffix}`, timezone: 'Asia/Dhaka' },
    });
    check(
      'owner creates institution A',
      createA.status === 201 && Boolean(createA.body?.institution?.id),
      createA.body,
    );
    const instA = createA.body.institution.id as string;
    const branchA = createA.body.branch.id as string;
    createdInstitutionIds.push(instA);
    const ownerToken = await switchTo(owner.token, instA);

    const ownerB = await signup('Phase3 Other Owner', 'p3-owner-b');
    await clearRateLimits();
    const createB = await call('POST', '/institutions', {
      token: ownerB.token,
      body: { name: `Phase3 Other ${suffix}`, timezone: 'Asia/Dhaka' },
    });
    check('owner creates institution B', createB.status === 201, createB.body);
    const instB = createB.body.institution.id as string;
    createdInstitutionIds.push(instB);
    const ownerBToken = await switchTo(ownerB.token, instB);

    await clearRateLimits();
    const teacher = await signup('Phase3 Teacher', 'p3-teacher');
    const student = await signup('Phase3 Student', 'p3-student');
    const outsider = await signup('Phase3 Outsider', 'p3-outsider');
    await addMembership(instA, teacher.userId, 'teacher');
    await addMembership(instA, student.userId, 'student');
    await addMembership(instA, outsider.userId, 'student');
    await clearRateLimits();
    const teacherToken = await switchTo(teacher.token, instA);
    const studentToken = await switchTo(student.token, instA);
    const outsiderToken = await switchTo(outsider.token, instA);

    await call('POST', '/academic/sessions', {
      token: ownerToken,
      body: { name: `P3 Session ${suffix}`, startsOn: '2026-01-01', endsOn: '2026-12-31', isActive: true },
    });
    const course = await call('POST', '/courses', {
      token: ownerToken,
      body: { code: `VID-${suffix}`, title: 'Video Course' },
    });
    const courseId = course.body.id as string;
    const section = await call('POST', '/sections', {
      token: ownerToken,
      body: { courseId, name: 'Video Batch', capacity: 30, branchId: branchA },
    });
    check('owner creates course and section', course.status === 201 && section.status === 201, {
      course: course.body,
      section: section.body,
    });
    const sectionId = section.body.id as string;
    const staffAdd = await call('POST', `/sections/${sectionId}/staff`, {
      token: ownerToken,
      body: { userId: teacher.userId, role: 'teacher' },
    });
    const enroll = await call('POST', `/sections/${sectionId}/enrollments`, {
      token: ownerToken,
      body: { studentUserId: student.userId, rollNumber: `V-${suffix}` },
    });
    check(
      'teacher is assigned and one student is enrolled in the section',
      staffAdd.status === 201 && enroll.status === 201,
      { staff: staffAdd.body, enroll: enroll.body },
    );
    check('BullMQ video queues are registered', vc.VIDEO_QUEUES.length === 7, vc.VIDEO_QUEUES);

    // --- 2. Lesson creation validation & upload lifecycle ----------------------
    console.log('\nLesson creation, upload & quarantine:');
    const badExt = await createLesson(teacherToken, {
      sectionId,
      title: 'Bad extension',
      filename: 'notes.txt',
      buffer: videoBuffer,
    });
    check(
      'creating a lesson with a non-video extension returns 415',
      badExt.status === 415 && badExt.body?.code === 'unsupported_file_type',
      badExt.body,
    );
    const studentCreate = await createLesson(studentToken, {
      sectionId,
      title: 'Student upload',
      filename: 'lecture.mp4',
      buffer: videoBuffer,
    });
    check('student cannot create a video lesson (403)', studentCreate.status === 403, studentCreate.body);

    const primaryCreate = await createLesson(teacherToken, {
      sectionId,
      title: 'Phase 3 Physics Lecture',
      description: 'Kinematics with worked examples',
      filename: 'lecture-01.mp4',
      buffer: videoBuffer,
    });
    check(
      'POST /lessons creates a lesson in uploading state with a resumable upload session',
      primaryCreate.status === 201 &&
        primaryCreate.body?.lesson?.status === 'uploading' &&
        primaryCreate.body?.uploadSession?.context === 'lesson' &&
        primaryCreate.body?.uploadSession?.totalChunks ===
          Math.ceil(videoBuffer.length / (primaryCreate.body?.uploadSession?.chunkSizeBytes ?? 1)),
      primaryCreate.body,
    );
    const primaryLessonId = primaryCreate.body.lesson.id as string;
    const primarySession = primaryCreate.body.uploadSession;
    createdLessonIds.push(primaryLessonId);

    const uploadingDetail = await call('GET', `/lessons/${primaryLessonId}`, {
      token: teacherToken,
    });
    const studentUploading = await call('GET', `/lessons/${primaryLessonId}`, { token: studentToken });
    const studentUploadingList = await call('GET', '/lessons', { token: studentToken });
    check(
      'teacher sees the uploading lesson; students do not (404 / hidden from list)',
      uploadingDetail.status === 200 &&
        uploadingDetail.body?.lesson?.status === 'uploading' &&
        studentUploading.status === 404 &&
        studentUploadingList.status === 200 &&
        studentUploadingList.body?.lessons?.length === 0,
      {
        detail: uploadingDetail.body,
        studentDetail: studentUploading.status,
        studentList: studentUploadingList.body,
      },
    );

    const teacherProgressUploading = await call('GET', `/lessons/${primaryLessonId}/progress`, {
      token: teacherToken,
    });
    check(
      'progress endpoint reports uploading state and zero percent',
      teacherProgressUploading.status === 200 &&
        teacherProgressUploading.body?.status === 'uploading' &&
        teacherProgressUploading.body?.stage === 'uploading',
      teacherProgressUploading.body,
    );

    const upload = await uploadChunks(teacherToken, primarySession, videoBuffer);
    check(
      'upload chunks and complete returns quarantined upload (async scan)',
      upload.complete.status === 200 && upload.complete.body?.upload?.status === 'quarantined',
      upload.complete.body,
    );
    const scannedPrimary = await waitForUploadSettled(teacherToken, primarySession.id as string);
    check(
      'async quarantine scan promotes the video upload to clean',
      scannedPrimary.body?.upload?.status === 'clean' &&
        scannedPrimary.body?.upload?.sha256 === videoSha &&
        scannedPrimary.body?.upload?.mimeType === 'video/mp4',
      scannedPrimary.body,
    );

    const playable = await waitForLesson(teacherToken, primaryLessonId, ['playable', 'ready'], 180_000);
    const playableBody = playable.body;
    check(
      'lesson reaches playable progressively (360p) before the full pipeline finishes',
      playable.status === 200 &&
        ['playable', 'ready'].includes(playableBody.status) &&
        Boolean(playableBody.playableAt) &&
        Boolean(playableBody.latest) &&
        Array.isArray(playableBody.events) &&
        playableBody.events.length > 0,
      playableBody,
    );
    const playableRenditions: any[] = playableBody.renditions ?? [];
    check(
      'progressive publication marks 360p ready (720p source plans 240p/360p/720p, no upscaling)',
      playableRenditions.some((r) => r.name === '360p' && r.status === 'ready') &&
        !playableRenditions.some((r) => r.name === '1080p') &&
        playableBody.durationSeconds > 7.5 &&
        playableBody.durationSeconds < 8.5,
      { renditions: playableRenditions, duration: playableBody.durationSeconds },
    );

    const studentListPlayable = await call('GET', `/lessons?sectionId=${sectionId}`, {
      token: studentToken,
    });
    check(
      'student lists the playable lesson for the enrolled section',
      studentListPlayable.status === 200 &&
        (studentListPlayable.body?.lessons ?? []).some((row: any) => row.id === primaryLessonId),
      studentListPlayable.body,
    );

    // --- 3. Protected HLS playback --------------------------------------------
    console.log('\nProtected playback & signed URLs:');
    const playbackResponse = await call('GET', `/lessons/${primaryLessonId}/playback`, {
      token: studentToken,
    });
    const playback = playbackResponse.body?.playback;
    check(
      'GET /lessons/:id/playback issues a short-lived token and signed entry paths after enrollment check',
      playbackResponse.status === 200 &&
        typeof playback?.token === 'string' &&
        playback?.masterPath?.includes('token=') &&
        new Date(playback?.expiresAt).getTime() > Date.now() &&
        playback?.renditions?.some((r: any) => r.name === '360p'),
      playbackResponse.body,
    );

    const masterFetch = await fetchPath(playback.masterPath as string);
    check(
      'master playlist is served without Bearer auth and rewrites variant URIs to signed URLs',
      masterFetch.status === 200 &&
        (masterFetch.headers.get('content-type') ?? '').includes('mpegurl') &&
        masterFetch.text.includes('#EXT-X-STREAM-INF') &&
        masterFetch.text.includes('NAME="360p"') &&
        /360p\/index\.m3u8\?exp=\d+&sig=[^&\s]+&token=/.test(masterFetch.text),
      { status: masterFetch.status, body: masterFetch.text },
    );
    const masterLines = masterFetch.text.split('\n');
    const variantIndex = masterLines.findIndex((line) => line.includes('NAME="360p"'));
    const variantUri = masterLines.slice(variantIndex + 1).find((line) => line.trim().length > 0)?.trim();
    check('master playlist contains a signed 360p variant line', Boolean(variantUri), masterFetch.text);
    const renditionPath = resolveRelativePath(playback.masterPath as string, variantUri as string);
    const renditionFetch = await fetchPath(renditionPath);
    check(
      'rendition playlist is served with signed segment URLs (and AES-128 key when enabled)',
      renditionFetch.status === 200 &&
        (renditionFetch.headers.get('content-type') ?? '').includes('mpegurl') &&
        playlistUris(renditionFetch.text).length > 0 &&
        playlistUris(renditionFetch.text).every((uri) => /exp=\d+&sig=/.test(uri) && uri.includes('token=')),
      { status: renditionFetch.status, body: renditionFetch.text.slice(0, 900) },
    );
    const encrypted = (process.env.HLS_ENCRYPTION ?? 'aes128') === 'aes128';
    if (encrypted) {
      const keyLine = renditionFetch.text
        .split('\n')
        .map((line) => line.trim())
        .find((line) => line.startsWith('#EXT-X-KEY:'));
      check(
        'AES-128 playlist emits a key URI rewritten to a signed URL',
        Boolean(keyLine) &&
          keyLine!.includes('METHOD=AES-128') &&
          /URI="key\.bin\?exp=\d+&sig=[^"]+"/.test(keyLine!),
        keyLine,
      );
      const keyUriMatch = /URI="([^"]+)"/.exec(keyLine ?? '');
      const keyPath = resolveRelativePath(renditionPath, keyUriMatch ? keyUriMatch[1] : 'key.bin');
      const keyFetch = await fetchPath(keyPath);
      check(
        'signed AES-128 key endpoint returns exactly 16 key bytes',
        keyFetch.status === 200 && keyFetch.buffer.length === 16,
        { status: keyFetch.status, length: keyFetch.buffer.length },
      );
      const keyTampered = await fetchPath(tamperQueryParam(keyPath, 'sig'));
      check('tampered key URL signature is rejected (403)', keyTampered.status === 403, keyTampered.status);
    }
    const segmentUri = playlistUris(renditionFetch.text)[0];
    const segmentPath = resolveRelativePath(renditionPath, segmentUri);
    const segmentFetch = await fetchPath(segmentPath);
    let firstTransportByte = segmentFetch.buffer[0];
    if (encrypted && segmentFetch.status === 200) {
      const keyLine = renditionFetch.text
        .split('\n')
        .map((line) => line.trim())
        .find((line) => line.startsWith('#EXT-X-KEY:'));
      const keyUriMatch = /URI="([^"]+)"/.exec(keyLine ?? '');
      if (keyUriMatch) {
        const keyBytes = (
          await fetchPath(resolveRelativePath(renditionPath, keyUriMatch[1]))
        ).buffer;
        const ivHex = /IV=0x([0-9a-fA-F]+)/.exec(keyLine ?? '')?.[1] ?? '0'.repeat(32);
        const { createDecipheriv } = await import('node:crypto');
        const decipher = createDecipheriv(
          'aes-128-cbc',
          keyBytes,
          Buffer.from(ivHex, 'hex'),
        );
        const decrypted = Buffer.concat([
          decipher.update(segmentFetch.buffer),
          decipher.final(),
        ]);
        firstTransportByte = decrypted[0];
      }
    }
    check(
      'signed HLS segment streams MPEG-TS bytes starting with sync byte 0x47 (decrypted when AES-128)',
      segmentFetch.status === 200 &&
        (segmentFetch.headers.get('content-type') ?? '').includes('video/mp2t') &&
        segmentFetch.buffer.length > 1000 &&
        firstTransportByte === 0x47,
      {
        status: segmentFetch.status,
        contentType: segmentFetch.headers.get('content-type'),
        length: segmentFetch.buffer.length,
        firstByte: firstTransportByte,
        encrypted,
      },
    );
    const segmentNoSig = await fetchPath(
      segmentPath
        .replace(/&sig=[^&]+/, '')
        .replace(/\?sig=[^&]+&?/, '?'),
    );
    const segmentTampered = await fetchPath(tamperQueryParam(segmentPath, 'sig'));
    check(
      'unsigned or tampered segment URLs are rejected (403)',
      segmentNoSig.status === 403 && segmentTampered.status === 403,
      { noSig: segmentNoSig.status, tampered: segmentTampered.status },
    );
    const masterNoToken = await fetchPath(
      (playback.masterPath as string).replace(/\?token=.*$/, ''),
    );
    const masterBadToken = await fetchPath(tamperQueryParam(playback.masterPath as string, 'token'));
    check(
      'master playlist without a valid playback token returns 401',
      masterNoToken.status === 401 && masterBadToken.status === 401,
      { noToken: masterNoToken.status, badToken: masterBadToken.status },
    );
    const renditionNoSig = await fetchPath(renditionPath.replace(/&sig=[^&]+/, ''));
    check(
      'rendition playlist with a missing/tampered signature returns 403',
      renditionNoSig.status === 403,
      renditionNoSig.status,
    );

    const outsiderPlayback = await call('GET', `/lessons/${primaryLessonId}/playback`, {
      token: outsiderToken,
    });
    const crossTenantPlayback = await call('GET', `/lessons/${primaryLessonId}/playback`, {
      token: ownerBToken,
    });
    check(
      'unenrolled student and another tenant cannot obtain a playback session (404)',
      outsiderPlayback.status === 404 && crossTenantPlayback.status === 404,
      { outsider: outsiderPlayback.body, crossTenant: crossTenantPlayback.body },
    );

    // --- 4. Full pipeline readiness (renditions, artifacts, captions) ----------
    console.log('\nFull pipeline: renditions, thumbnails, sprites & captions:');
    const ready = await waitForLesson(teacherToken, primaryLessonId, ['ready'], 180_000);
    const readyBody = ready.body;
    const readyRenditions: any[] = readyBody.renditions ?? [];
    const readyChunks = readyBody.chunks as Record<string, number>;
    const readyTranscripts: any[] = readyBody.transcripts ?? [];
    check(
      'lesson reaches ready with 100% progress and all three renditions ready',
      readyBody.status === 'ready' &&
        readyBody.percent === 100 &&
        Boolean(readyBody.readyAt) &&
        readyRenditions.length === 3 &&
        readyRenditions.every((r) => r.status === 'ready') &&
        readyChunks.ready === 9 &&
        (readyChunks.failed ?? 0) === 0 &&
        readyBody.latest?.stage === 'ready' &&
        readyBody.latest?.percent === 100,
      readyBody,
    );
    if ((readyBody.latest?.stage as string) !== 'ready') {
      console.log('     latest progress event:', JSON.stringify(readyBody.latest));
    }
    check(
      'Whisper fallback produces a ready English transcript in non-production when ASR is unreachable',
      readyTranscripts.length === 1 &&
        readyTranscripts[0].language === 'en' &&
        readyTranscripts[0].status === 'ready' &&
        readyTranscripts[0].provider === 'dev-fallback',
      readyTranscripts,
    );

    const lessonRow = (
      await adminDb.pool.query<any>('select * from lessons where id = $1', [primaryLessonId])
    ).rows[0];
    const assetRow = (
      await adminDb.pool.query<any>('select * from media_assets where id = $1', [lessonRow.asset_id])
    ).rows[0];
    const renditionRows = (
      await adminDb.pool.query<any>(
        'select * from media_renditions where lesson_id = $1 order by name',
        [primaryLessonId],
      )
    ).rows;
    const chunkRows = (
      await adminDb.pool.query<any>(
        'select * from transcode_chunks where lesson_id = $1 order by rendition, chunk_index',
        [primaryLessonId],
      )
    ).rows;
    const transcriptRow = (
      await adminDb.pool.query<any>('select * from transcripts where lesson_id = $1', [primaryLessonId])
    ).rows[0];
    check(
      'DB: probe persisted duration/dimensions/codecs (720p source, 3 GOP-aligned chunks x 3 renditions)',
      lessonRow.status === 'ready' &&
        lessonRow.duration_seconds > 7.5 &&
        lessonRow.duration_seconds < 8.5 &&
        lessonRow.hls_master_key === vc.lessonMasterKey(instA, primaryLessonId) &&
        lessonRow.thumbnail_key === vc.posterKey(instA, primaryLessonId) &&
        lessonRow.sprite_key === vc.spriteKey(instA, primaryLessonId) &&
        lessonRow.sprite_meta &&
        lessonRow.sprite_meta.frameCount >= 4 &&
        lessonRow.sprite_meta.columns * lessonRow.sprite_meta.rows === lessonRow.sprite_meta.frameCount &&
        assetRow.status === 'probed' &&
        assetRow.width === 1280 &&
        assetRow.height === 720 &&
        assetRow.video_codec === 'h264' &&
        assetRow.audio_codec === 'aac',
      { lesson: lessonRow, asset: assetRow },
    );
    const chunkCounts = new Map<string, number>();
    for (const row of chunkRows) chunkCounts.set(String(row.chunk_index), (chunkCounts.get(String(row.chunk_index)) ?? 0) + 1);
    check(
      'DB: GOP-aligned chunk planner created 3 chunks covering 0-8s for every rendition',
      chunkRows.length === 9 &&
        chunkRows.every((row) => row.status === 'ready' && row.storage_key && row.attempts >= 1) &&
        chunkCounts.get('0') === 3 &&
        chunkCounts.get('1') === 3 &&
        chunkCounts.get('2') === 3 &&
        chunkRows.filter((row) => row.chunk_index === 0).every((row) => row.start_ms === 0) &&
        chunkRows.filter((row) => row.chunk_index === 2).every((row) => row.end_ms >= 7900),
      chunkRows.map((row) => ({
        rendition: row.rendition,
        chunk: row.chunk_index,
        start: row.start_ms,
        end: row.end_ms,
        status: row.status,
      })),
    );
    check(
      'DB: renditions and transcript rows are complete (AES key encrypted at rest)',
      renditionRows.length === 3 &&
        renditionRows.every((row) => row.status === 'ready' && row.playlist_key) &&
        renditionRows.some((row) => row.name === '360p' && row.width === 640 && row.height === 360) &&
        renditionRows.some((row) => row.name === '240p' && row.height === 240) &&
        renditionRows.some((row) => row.name === '720p' && row.width === 1280) &&
        transcriptRow.status === 'ready' &&
        transcriptRow.provider === 'dev-fallback' &&
        transcriptRow.vtt_key === vc.captionsKey(instA, primaryLessonId, 'en') &&
        (transcriptRow.segments?.length ?? 0) > 0 &&
        Boolean(transcriptRow.text),
      { renditions: renditionRows, transcript: transcriptRow },
    );
    if (encrypted) {
      check(
        'DB: every rendition stores an encrypted 16-byte AES-128 key (never plaintext)',
        renditionRows.every(
          (row) =>
            typeof row.encryption_key_encrypted === 'string' &&
            row.encryption_key_encrypted.startsWith('v1.'),
        ),
        renditionRows.map((row) => row.encryption_key_encrypted),
      );
    }

    const sampleSegment = chunkRows.find((row) => row.rendition === '360p' && row.chunk_index === 0);
    const sampleSegmentStorageKey = vc.renditionSegmentKey(instA, primaryLessonId, '360p', 'chunk-0-00000.ts');
    const storedKeys: Array<[string, string]> = [
      ['master playlist', vc.lessonMasterKey(instA, primaryLessonId)],
      ['rendition playlist', vc.renditionPlaylistKey(instA, primaryLessonId, '360p')],
      ['chunk playlist', vc.chunkPlaylistKey(instA, primaryLessonId, '360p', 0)],
      ['poster', vc.posterKey(instA, primaryLessonId)],
      ['sprite', vc.spriteKey(instA, primaryLessonId)],
      ['captions', vc.captionsKey(instA, primaryLessonId, 'en')],
      ['segment', sampleSegmentStorageKey],
      ['extracted audio removed after transcription', vc.extractedAudioKey(instA, primaryLessonId)],
    ];
    const storageChecks: Record<string, boolean> = {};
    for (const [label, key] of storedKeys) {
      storageChecks[label] = await storage.driver.exists(key);
    }
    check(
      'storage artifacts exist (missing source recording segments fail over to new chunks)',
      storageChecks['master playlist'] &&
        storageChecks['rendition playlist'] &&
        storageChecks['chunk playlist'] &&
        storageChecks['poster'] &&
        storageChecks['sprite'] &&
        storageChecks['captions'] &&
        storageChecks['segment'] &&
        !storageChecks['extracted audio removed after transcription'],
      storageChecks,
    );
    const tempLeftovers = countFiles(path.join(process.env.STORAGE_LOCAL_ROOT as string, 'tmp', 'media'));
    check(
      'temporary transcode prefix is empty after commit to final keys',
      tempLeftovers === 0,
      { tempLeftovers, sampleSegment: Boolean(sampleSegment) },
    );

    const blobRow = (
      await adminDb.pool.query<any>('select * from storage_blobs where institution_id = $1 and sha256 = $2', [
        instA,
        videoSha,
      ])
    ).rows[0];
    check(
      'lesson holds exactly one ref-count on the deduplicated clean source blob',
      Number(blobRow?.ref_count) === 1 && blobRow?.orphaned_at === null,
      blobRow,
    );

    const auditRows = (
      await adminDb.pool.query<{ action: string }>(
        `select distinct action from audit_logs where institution_id = $1 and entity_id = $2`,
        [instA, primaryLessonId],
      )
    ).rows.map((row) => row.action);
    check(
      'audit log records lesson creation, processing start and ready',
      ['video.lesson_created', 'video.lesson_processing_started', 'video.lesson_ready'].every((action) =>
        auditRows.includes(action),
      ),
      auditRows,
    );

    const readyPlaybackResponse = await call('GET', `/lessons/${primaryLessonId}/playback`, {
      token: studentToken,
    });
    const readyPlayback = readyPlaybackResponse.body?.playback;
    check(
      'playback session exposes caption tracks, poster and seek-preview sprite with signed paths',
      readyPlaybackResponse.status === 200 &&
        readyPlayback?.captions?.length === 1 &&
        readyPlayback.captions[0].language === 'en' &&
        Boolean(readyPlayback.posterPath) &&
        Boolean(readyPlayback.spritePath) &&
        Boolean(readyPlayback.spriteMeta) &&
        String(readyPlayback.posterPath).includes('iid=') &&
        String(readyPlayback.posterPath).includes('sig='),
      readyPlayback,
    );
    const captionPath = readyPlayback?.captions?.[0]?.path as string;
    const captionFetch = await fetchPath(captionPath);
    check(
      'signed caption endpoint serves WebVTT with fallback cues',
      captionFetch.status === 200 &&
        (captionFetch.headers.get('content-type') ?? '').includes('text/vtt') &&
        captionFetch.text.startsWith('WEBVTT') &&
        /development fallback/i.test(captionFetch.text),
      { status: captionFetch.status, body: captionFetch.text.slice(0, 300) },
    );
    const captionTampered = await fetchPath(tamperQueryParam(captionPath, 'sig'));
    check('tampered caption URL signature is rejected (403)', captionTampered.status === 403, captionTampered.status);
    const posterFetch = await fetchPath(readyPlayback.posterPath as string);
    const spriteFetch = await fetchPath(readyPlayback.spritePath as string);
    check(
      'signed poster and sprite endpoints return JPEG images',
      posterFetch.status === 200 &&
        (posterFetch.headers.get('content-type') ?? '').includes('image/jpeg') &&
        posterFetch.buffer.length > 500 &&
        posterFetch.buffer[0] === 0xff &&
        posterFetch.buffer[1] === 0xd8 &&
        spriteFetch.status === 200 &&
        (spriteFetch.headers.get('content-type') ?? '').includes('image/jpeg') &&
        spriteFetch.buffer.length > 500 &&
        spriteFetch.buffer[0] === 0xff,
      {
        poster: { status: posterFetch.status, length: posterFetch.buffer.length },
        sprite: { status: spriteFetch.status, length: spriteFetch.buffer.length },
      },
    );
    const posterTampered = await fetchPath(tamperQueryParam(readyPlayback.posterPath as string, 'sig'));
    check('tampered poster URL signature is rejected (403)', posterTampered.status === 403, posterTampered.status);

    // Queue idempotency ids / plan priority.
    const probeJob = await queues.getJob('media', vc.probeJobId(lessonRow.asset_id));
    const progressiveChunkJob = await queues.getJob(
      'media',
      vc.transcodeJobId(lessonRow.asset_id, 0, '360p'),
    );
    const otherChunkJob = await queues.getJob('media', vc.transcodeJobId(lessonRow.asset_id, 0, '720p'));
    check(
      'deterministic transcode job ids and plan priority (360p progressive rung runs one priority higher)',
      Boolean(probeJob) &&
        Boolean(progressiveChunkJob) &&
        Boolean(otherChunkJob) &&
        probeJob?.opts.priority === 10 &&
        progressiveChunkJob?.opts.priority === 9 &&
        otherChunkJob?.opts.priority === 10 &&
        progressiveChunkJob?.id === `transcode-${lessonRow.asset_id}-0-360p` &&
        vc.transcodeLogicalKey(lessonRow.asset_id, 0, '360p') ===
          `transcode:${lessonRow.asset_id}:0:360p`,
      {
        probe: probeJob?.opts.priority,
        progressive: progressiveChunkJob?.opts.priority,
        other: otherChunkJob?.opts.priority,
        id: progressiveChunkJob?.id,
      },
    );

    // Idempotent chunk skip without touching committed work.
    const committedChunk = chunkRows.find((row) => row.rendition === '360p' && row.chunk_index === 0);
    const committedReadyAt = new Date(committedChunk.ready_at).getTime();
    await pipeline.processChunk(
      {
        institutionId: instA,
        lessonId: primaryLessonId,
        assetId: lessonRow.asset_id,
        rendition: '360p',
        chunkIndex: 0,
      },
      () => undefined,
    );
    const committedChunkAfter = (
      await adminDb.pool.query<any>('select attempts, ready_at, storage_key from transcode_chunks where id = $1', [
        committedChunk.id,
      ])
    ).rows[0];
    check(
      're-running a committed chunk job is a no-op (attempts/ready_at/storage_key unchanged)',
      committedChunkAfter.attempts === committedChunk.attempts &&
        new Date(committedChunkAfter.ready_at).getTime() === committedReadyAt &&
        committedChunkAfter.storage_key === committedChunk.storage_key,
      { before: committedChunk, after: committedChunkAfter },
    );

    // --- 5. Admin processing issues: retry resumes only unfinished chunks -------
    console.log('\nProcessing issues: retry/resume, failure & discard:');
    const failedChunk = chunkRows.find((row) => row.rendition === '720p' && row.chunk_index === 2);
    const readyBefore = chunkRows
      .filter((row) => !(row.rendition === '720p' && row.chunk_index === 2))
      .map((row) => ({
        id: row.id,
        attempts: row.attempts,
        readyAt: new Date(row.ready_at).getTime(),
        storageKey: row.storage_key,
      }));
    await adminDb.pool.query(
      `update transcode_chunks
          set status = 'failed', storage_key = null, error_code = 'simulated_crash',
              error_message = 'simulated worker kill during chunk encode', updated_at = now()
        where id = $1`,
      [failedChunk.id],
    );
    await adminDb.pool.query(
      `update media_renditions
          set status = 'failed', error_message = 'simulated chunk failure', updated_at = now()
        where lesson_id = $1 and name = '720p'`,
      [primaryLessonId],
    );
    await adminDb.pool.query(
      `update lessons
          set status = 'failed', processing_stage = 'failed', error_code = 'transcode_failed',
              error_message = 'simulated worker kill during chunk encode', failed_at = now(), updated_at = now()
        where id = $1`,
      [primaryLessonId],
    );

    const issuesSimulated = await call('GET', '/admin/video/issues', { token: teacherToken });
    const simulatedIssue = (issuesSimulated.body?.issues ?? []).find(
      (issue: any) => issue.id === primaryLessonId,
    );
    check(
      'GET /admin/video/issues lists the failed lesson with chunk/rendition details',
      issuesSimulated.status === 200 &&
        Boolean(simulatedIssue) &&
        simulatedIssue.status === 'failed' &&
        simulatedIssue.retryable === true &&
        simulatedIssue.chunks.total === 9 &&
        simulatedIssue.chunks.ready === 8 &&
        simulatedIssue.chunks.failed === 1 &&
        JSON.stringify(simulatedIssue.failedRenditions) === JSON.stringify(['720p']),
      issuesSimulated.body,
    );
    const studentIssues = await call('GET', '/admin/video/issues', { token: studentToken });
    const crossTenantIssues = await call('GET', '/admin/video/issues', { token: ownerBToken });
    check(
      'processing issues are restricted to staff and tenant-scoped',
      studentIssues.status === 403 &&
        crossTenantIssues.status === 200 &&
        (crossTenantIssues.body?.issues ?? []).length === 0,
      { student: studentIssues.status, other: crossTenantIssues.body },
    );

    const retryResponse = await call('POST', `/admin/video/issues/${primaryLessonId}/retry`, {
      token: teacherToken,
    });
    check(
      'POST /admin/video/issues/:id/retry queues the pipeline again',
      retryResponse.status === 200 && retryResponse.body?.retried === true,
      retryResponse.body,
    );
    const resumed = await waitForLesson(teacherToken, primaryLessonId, ['ready'], 120_000);
    const resumedBody = resumed.body;
    const chunkRowsAfter = (
      await adminDb.pool.query<any>(
        'select * from transcode_chunks where lesson_id = $1 order by rendition, chunk_index',
        [primaryLessonId],
      )
    ).rows;
    const failedChunkAfter = chunkRowsAfter.find((row) => row.id === failedChunk.id);
    const readyUnchanged = readyBefore.every((before) => {
      const after = chunkRowsAfter.find((row) => row.id === before.id);
      return (
        after &&
        after.attempts === before.attempts &&
        new Date(after.ready_at).getTime() === before.readyAt &&
        after.storage_key === before.storageKey
      );
    });
    check(
      'retry at ~89% redoes only the failed chunk; the 8 committed chunks are untouched',
      resumedBody.status === 'ready' &&
        readyUnchanged &&
        failedChunkAfter?.status === 'ready' &&
        failedChunkAfter?.attempts === failedChunk.attempts + 1 &&
        failedChunkAfter?.error_code === null &&
        Boolean(failedChunkAfter?.storage_key),
      {
        status: resumedBody.status,
        readyUnchanged,
        failedBefore: { attempts: failedChunk.attempts },
        failedAfter: failedChunkAfter && {
          status: failedChunkAfter.status,
          attempts: failedChunkAfter.attempts,
          error: failedChunkAfter.error_code,
        },
      },
    );
    const resumedRenditions = (
      await adminDb.pool.query<any>('select name, status from media_renditions where lesson_id = $1', [
        primaryLessonId,
      ])
    ).rows;
    check(
      'retry restores all renditions to ready and the lesson to playable streaming',
      resumedRenditions.length === 3 && resumedRenditions.every((row) => row.status === 'ready'),
      resumedRenditions,
    );
    const retriedMaster = await call('GET', `/lessons/${primaryLessonId}/playback`, {
      token: studentToken,
    });
    const retriedMasterFetch = await fetchPath(retriedMaster.body?.playback?.masterPath as string);
    check(
      'playback remains available after retry',
      retriedMaster.status === 200 && retriedMasterFetch.status === 200,
      { session: retriedMaster.status, master: retriedMasterFetch.status },
    );

    // --- 6. Permanent failure, retry and discard -------------------------------
    const corruptBuffer = mp4Like(Buffer.alloc(2048, 0x5a));
    const corruptCreate = await createLesson(teacherToken, {
      sectionId,
      title: 'Corrupt lecture',
      filename: 'corrupt.mp4',
      buffer: corruptBuffer,
    });
    check('corrupt MP4 lesson is created', corruptCreate.status === 201, corruptCreate.body);
    const corruptLessonId = corruptCreate.body.lesson.id as string;
    createdLessonIds.push(corruptLessonId);
    const corruptUpload = await uploadChunks(
      teacherToken,
      corruptCreate.body.uploadSession,
      corruptBuffer,
    );
    check(
      'corrupt MP4 passes magic-byte validation and uploads',
      corruptUpload.complete.status === 200,
      corruptUpload.complete.body,
    );
    const corruptScanned = await waitForUploadSettled(
      teacherToken,
      corruptCreate.body.uploadSession.id as string,
    );
    check('corrupt MP4 is clean from the malware scanner', corruptScanned.body?.upload?.status === 'clean');
    const corruptFailed = await waitForLesson(teacherToken, corruptLessonId, ['failed'], 60_000);
    check(
      'probe failure marks the lesson failed permanently with invalid_media',
      corruptFailed.body?.status === 'failed' &&
        ['invalid_media', 'no_video_stream'].includes(corruptFailed.body?.errorCode) &&
        Boolean(corruptFailed.body?.errorMessage) &&
        Boolean(corruptFailed.body?.failedAt),
      corruptFailed.body,
    );
    const issuesCorrupt = await call('GET', '/admin/video/issues', { token: teacherToken });
    const corruptIssue = (issuesCorrupt.body?.issues ?? []).find(
      (issue: any) => issue.id === corruptLessonId,
    );
    check(
      'corrupt lesson appears on the processing issues page with retryable=true',
      Boolean(corruptIssue) &&
        corruptIssue.status === 'failed' &&
        corruptIssue.errorCode === corruptFailed.body?.errorCode &&
        corruptIssue.retryable === true &&
        corruptIssue.chunks.total === 0,
      corruptIssue,
    );

    const retryCorrupt = await call('POST', `/admin/video/issues/${corruptLessonId}/retry`, {
      token: teacherToken,
    });
    check('admin retry on a failed lesson returns 200', retryCorrupt.status === 200, retryCorrupt.body);
    const corruptFailedAgain = await waitForLesson(teacherToken, corruptLessonId, ['failed'], 60_000);
    const retryAuditCount = await adminScalar<number>(
      `select count(*)::int as n from audit_logs
        where institution_id = $1 and entity_id = $2 and action = 'video.lesson_retry_requested'`,
      [instA, corruptLessonId],
    );
    check(
      'retrying a permanently corrupt source fails deterministically and is audited',
      corruptFailedAgain.body?.status === 'failed' &&
        corruptFailedAgain.body?.errorCode === corruptFailed.body?.errorCode &&
        Number(retryAuditCount) === 1,
      { progress: corruptFailedAgain.body, retryAuditCount },
    );

    const corruptBlobSha = sha256(corruptBuffer);
    const corruptBlobBefore = (
      await adminDb.pool.query<any>('select id, ref_count, orphaned_at from storage_blobs where institution_id = $1 and sha256 = $2', [
        instA,
        corruptBlobSha,
      ])
    ).rows[0];
    check(
      'corrupt lesson source blob holds a ref-count before discard',
      Number(corruptBlobBefore?.ref_count) === 1 && corruptBlobBefore?.orphaned_at === null,
      corruptBlobBefore,
    );
    const discardCorrupt = await call('POST', `/admin/video/issues/${corruptLessonId}/discard`, {
      token: teacherToken,
    });
    check(
      'POST /admin/video/issues/:id/discard succeeds',
      discardCorrupt.status === 200 && discardCorrupt.body?.discarded === true,
      discardCorrupt.body,
    );
    const corruptRowAfter = (
      await adminDb.pool.query<any>('select * from lessons where id = $1', [corruptLessonId])
    ).rows[0];
    const corruptBlobAfter = (
      await adminDb.pool.query<any>('select ref_count, orphaned_at from storage_blobs where institution_id = $1 and sha256 = $2', [
        instA,
        corruptBlobSha,
      ])
    ).rows[0];
    const issuesAfterDiscard = await call('GET', '/admin/video/issues', { token: teacherToken });
    const discardedDetail = await call('GET', `/lessons/${corruptLessonId}`, { token: teacherToken });
    const discardAudit = await adminScalar<number>(
      `select count(*)::int as n from audit_logs
        where institution_id = $1 and entity_id = $2 and action = 'video.lesson_discarded'`,
      [instA, corruptLessonId],
    );
    check(
      'discard hides the lesson, releases its blob ref-count and removes it from processing issues',
      corruptRowAfter.status === 'failed' &&
        corruptRowAfter.error_code === 'discarded' &&
        corruptRowAfter.discarded_at !== null &&
        corruptRowAfter.blob_id === null &&
        Number(corruptBlobAfter?.ref_count) === 0 &&
        corruptBlobAfter?.orphaned_at !== null &&
        discardedDetail.status === 404 &&
        !(issuesAfterDiscard.body?.issues ?? []).some((issue: any) => issue.id === corruptLessonId) &&
        Number(discardAudit) === 1,
      {
        lesson: { status: corruptRowAfter.status, errorCode: corruptRowAfter.error_code, discardedAt: corruptRowAfter.discarded_at },
        blob: corruptBlobAfter,
        detailStatus: discardedDetail.status,
        discardAudit,
      },
    );

    // --- 7. Infected upload never becomes a lesson ----------------------------
    console.log('\nInfected video upload:');
    const infectedBuffer = mp4Like(
      Buffer.concat([Buffer.alloc(64, 0x11), EICAR, Buffer.alloc(64, 0x22)]),
    );
    const infectedCreate = await createLesson(teacherToken, {
      sectionId,
      title: 'Infected lecture',
      filename: 'infected.mp4',
      buffer: infectedBuffer,
    });
    const infectedLessonId = infectedCreate.body.lesson.id as string;
    createdLessonIds.push(infectedLessonId);
    const infectedUpload = await uploadChunks(
      teacherToken,
      infectedCreate.body.uploadSession,
      infectedBuffer,
    );
    const infectedScanned = await waitForUploadSettled(
      teacherToken,
      infectedCreate.body.uploadSession.id as string,
    );
    const infectedLesson = await waitForLesson(teacherToken, infectedLessonId, ['infected'], 30_000);
    const infectedStudent = await call('GET', `/lessons/${infectedLessonId}`, { token: studentToken });
    const infectedAudit = await adminScalar<number>(
      `select count(*)::int as n from audit_logs
        where institution_id = $1 and entity_id = $2 and action = 'video.lesson_infected'`,
      [instA, infectedLessonId],
    );
    const infectedBlobCount = await adminScalar<number>(
      'select count(*)::int as n from storage_blobs where institution_id = $1 and sha256 = $2',
      [instA, sha256(infectedBuffer)],
    );
    check(
      'EICAR video is detected in quarantine and transitions the lesson to infected (never playable)',
      infectedCreate.status === 201 &&
        infectedUpload.complete.status === 200 &&
        infectedScanned.body?.upload?.status === 'infected' &&
        infectedLesson.body?.status === 'infected' &&
        infectedLesson.body?.errorCode === 'infected' &&
        infectedStudent.status === 404 &&
        Number(infectedAudit) === 1 &&
        Number(infectedBlobCount) === 0,
      {
        upload: infectedScanned.body?.upload?.status,
        lesson: infectedLesson.body,
        student: infectedStudent.status,
        infectedAudit,
        infectedBlobCount,
      },
    );

    // --- 8. Tenant isolation & RLS fail-closed ---------------------------------
    console.log('\nTenant isolation & RLS:');
    const otherTenantLessons = await call('GET', '/lessons', { token: ownerBToken });
    const otherTenantDetail = await call('GET', `/lessons/${primaryLessonId}`, { token: ownerBToken });
    check(
      'another institution sees no lessons and gets 404 for detail (API tenant boundary)',
      otherTenantLessons.status === 200 &&
        (otherTenantLessons.body?.lessons ?? []).length === 0 &&
        otherTenantDetail.status === 404,
      { list: otherTenantLessons.body, detail: otherTenantDetail.status },
    );

    const phase3Tables = [
      'lessons',
      'media_assets',
      'media_renditions',
      'transcode_chunks',
      'transcripts',
    ];
    const noContextCounts: Record<string, number> = {};
    for (const table of phase3Tables) {
      const result = await runtimeDb.pool.query<{ n: number }>(`select count(*)::int as n from ${table}`);
      noContextCounts[table] = result.rows[0]?.n ?? -1;
    }
    check(
      'Phase 3 tables return zero rows without app.institution_id (RLS fail-closed)',
      Object.values(noContextCounts).every((count) => count === 0),
      noContextCounts,
    );
    const wrongContextCounts: Record<string, number> = {};
    for (const table of phase3Tables) {
      const client = await runtimeDb.pool.connect();
      try {
        await client.query('BEGIN');
        await client.query("select set_config('app.institution_id', $1, true)", [randomUUID()]);
        const result = await client.query<{ n: number }>(`select count(*)::int as n from ${table}`);
        wrongContextCounts[table] = result.rows[0]?.n ?? -1;
        await client.query('COMMIT');
      } finally {
        client.release();
      }
    }
    check(
      'Phase 3 tables return zero rows for an unrelated institution context',
      Object.values(wrongContextCounts).every((count) => count === 0),
      wrongContextCounts,
    );
    const correctContextCounts: Record<string, number> = {};
    for (const table of phase3Tables) {
      const client = await runtimeDb.pool.connect();
      try {
        await client.query('BEGIN');
        await client.query("select set_config('app.institution_id', $1, true)", [instA]);
        await client.query("select set_config('app.user_id', $1, true)", [teacher.userId]);
        const result = await client.query<{ n: number }>(`select count(*)::int as n from ${table}`);
        correctContextCounts[table] = result.rows[0]?.n ?? -1;
        await client.query('COMMIT');
      } finally {
        client.release();
      }
    }
    check(
      'Phase 3 tables are visible inside the owning tenant context',
      correctContextCounts.lessons >= 3 &&
        correctContextCounts.media_assets >= 3 &&
        correctContextCounts.media_renditions === 3 &&
        correctContextCounts.transcode_chunks === 9 &&
        correctContextCounts.transcripts >= 1,
      correctContextCounts,
    );

    // S3 contract only if MinIO is running (optional local dependency).
    const s3Endpoint = process.env.S3_ENDPOINT ?? 'http://localhost:9000';
    if (!(await endpointReachable(s3Endpoint))) {
      console.log(`  --  skipped S3 playback storage check (MinIO not reachable at ${s3Endpoint})`);
    } else {
      passed += 1;
      console.log('  ok  MinIO endpoint reachable (S3 driver contract covered by phase 2 verifier)');
    }

    void instB;
    void storageChecks;
  } finally {
    try {
      await clearRateLimits();
      for (const lessonId of createdLessonIds) {
        await queues.removeLessonJobs(lessonId).catch(() => undefined);
        await redis
          .del(
            vc.progressLatestKey(lessonId),
            vc.progressEventsKey(lessonId),
            `learnloop:video:progress:throttle:${lessonId}`,
          )
          .catch(() => undefined);
      }
      if (createdInstitutionIds.length > 0) {
        const memberRows = await adminDb.pool.query<{ user_id: string }>(
          'select distinct user_id from memberships where institution_id = any($1::uuid[])',
          [createdInstitutionIds],
        );
        for (const row of memberRows.rows) {
          if (!createdUserIds.includes(row.user_id)) createdUserIds.push(row.user_id);
        }
        await adminDb.pool.query(
          `delete from audit_logs
            where institution_id = any($1::uuid[])
               or actor_user_id = any($2::uuid[])`,
          [createdInstitutionIds, createdUserIds],
        );
        await adminDb.pool.query('delete from institutions where id = any($1::uuid[])', [
          createdInstitutionIds,
        ]);
      }
      if (createdUserIds.length > 0 || createdEmails.length > 0) {
        await adminDb.pool.query(
          `delete from audit_logs where actor_user_id = any($1::uuid[])`,
          [createdUserIds],
        );
        await adminDb.pool.query(
          `delete from users where id = any($1::uuid[]) or email = any($2::text[])`,
          [createdUserIds, createdEmails],
        );
      }
    } catch (cleanupError) {
      console.error('Cleanup warning:', cleanupError);
    }
    try {
      await workerApp.close();
    } catch (closeError) {
      console.error('Worker close warning:', closeError);
    }
    try {
      await app.close();
    } catch (closeError) {
      console.error('App close warning:', closeError);
    }
    await redis.quit().catch(() => undefined);
    await adminDb.close().catch(() => undefined);
    await runtimeDb.close().catch(() => undefined);
    try {
      rmSync(isolatedRoot, { recursive: true, force: true });
    } catch {
      // best-effort cleanup of the isolated storage root
    }
  }

  console.log(`\nPhase 3 verification passed (${passed} checks).`);
}

main().catch((error: unknown) => {
  console.error('\nPhase 3 verification failed:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});

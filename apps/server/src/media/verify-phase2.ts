import 'reflect-metadata';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { NestFactory } from '@nestjs/core';
import { createDb } from '@learnloop/db';
import { Redis } from 'ioredis';
import { runStorageContract } from '../storage/storage-contract';
import { LocalDiskDriver } from '../storage/local-disk.driver';
import { S3Driver } from '../storage/s3.driver';

/**
 * End-to-end verification of Phase 2 (Courses, Storage & Materials) against
 * real Postgres (RLS app role), Redis/BullMQ and configured storage.
 *
 *   pnpm build && pnpm --filter @learnloop/server verify:phase2
 *
 * Runs the API on a random port and the real WorkerModule in-process so the
 * quarantine scan travels through the BullMQ `media` queue when
 * MEDIA_SCAN_MODE=async (the verifier defaults to async). When ClamAV is not
 * running, the documented dev/test EICAR fallback keeps the flow deterministic.
 */

interface ApiResult {
  status: number;
  body: any;
  text: string;
  headers: Headers;
}

const suffix = randomUUID().slice(0, 8);
const isolatedRoot = mkdtempSync(path.join(os.tmpdir(), 'learnloop-phase2-'));
process.env.STORAGE_LOCAL_ROOT = path.join(isolatedRoot, 'storage');
process.env.MEDIA_SCAN_MODE = process.env.VERIFY_PHASE2_SCAN_MODE ?? 'async';

const createdInstitutionIds: string[] = [];
const createdUserIds: string[] = [];
const createdEmails: string[] = [];
let passed = 0;
let skipped = 0;

const EICAR = Buffer.from(
  'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*',
  'ascii',
);

function check(name: string, condition: boolean, detail?: unknown): void {
  if (!condition) {
    throw new Error(
      `FAILED: ${name}${detail === undefined ? '' : ` -> ${JSON.stringify(detail)}`}`,
    );
  }
  passed += 1;
  console.log(`  ok  ${name}`);
}

function skip(name: string): void {
  skipped += 1;
  console.log(`  --  skipped: ${name}`);
}

function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function makePdf(marker: string, paddingBytes = 0): Buffer {
  const body = `%PDF-1.4\n% LearnLoop Phase 2 fixture ${marker}\n${'lorem ipsum dolor sit amet '.repeat(
    Math.ceil(paddingBytes / 27),
  )}\n%%EOF\n`;
  return Buffer.from(body, 'utf8');
}

function makeEicarPdf(marker: string): Buffer {
  return Buffer.concat([
    Buffer.from(`%PDF-1.4\n% LearnLoop Phase 2 infected fixture ${marker}\n`, 'ascii'),
    EICAR,
    Buffer.from('\n%%EOF\n', 'ascii'),
  ]);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

async function main(): Promise<void> {
  // Dynamic imports AFTER env overrides so ConfigModule picks them up.
  const { AppModule } = await import('../app.module');
  const { WorkerModule } = await import('../worker.module');
  const { StorageService } = await import('../storage/storage.service');
  const { StorageHousekeepingService } = await import('./storage-housekeeping.service');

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
  const housekeeping = app.get(StorageHousekeepingService);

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

  async function waitForUpload(token: string, sessionId: string): Promise<any> {
    let last: any;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const response = await call('GET', `/uploads/${sessionId}`, { token });
      last = response;
      const status = response.body?.upload?.status;
      if (response.status === 200 && ['clean', 'infected', 'rejected'].includes(status)) {
        return response.body.upload;
      }
      await sleep(100);
    }
    throw new Error(
      `Upload ${sessionId} did not finish scanning in time: ${JSON.stringify(last?.body)}`,
    );
  }

  async function startUpload(token: string, input: Record<string, unknown>): Promise<ApiResult> {
    return call('POST', '/uploads', { token, body: input });
  }

  async function completeAndWait(
    token: string,
    sessionId: string,
  ): Promise<{ complete: ApiResult; upload: any }> {
    const complete = await call('POST', `/uploads/${sessionId}/complete`, { token });
    if (complete.status !== 200) return { complete, upload: null };
    const upload = await waitForUpload(token, sessionId);
    return { complete, upload };
  }

  /** Uploads a file using the session's chunk size; optionally reorders chunks. */
  async function uploadBuffer(
    token: string,
    options: {
      context?: 'lesson' | 'submission' | 'avatar';
      sectionId?: string;
      filename: string;
      buffer: Buffer;
      expectedSha256?: string;
      reverseChunks?: boolean;
    },
  ): Promise<{
    sessionId: string;
    session: any;
    complete: ApiResult;
    upload: any;
  }> {
    const started = await startUpload(token, {
      context: options.context ?? 'lesson',
      ...(options.sectionId ? { sectionId: options.sectionId } : {}),
      filename: options.filename,
      sizeBytes: options.buffer.length,
      ...(options.expectedSha256 ? { expectedSha256: options.expectedSha256 } : {}),
    });
    check(
      `start upload ${options.filename} (${options.buffer.length} bytes) returns 201`,
      started.status === 201 && Boolean(started.body?.session?.id),
      started.body,
    );
    const sessionId = started.body.session.id as string;
    const chunkSize = started.body.session.chunkSizeBytes as number;
    const totalChunks = started.body.session.totalChunks as number;
    const order = Array.from({ length: totalChunks }, (_, index) => index);
    if (options.reverseChunks) order.reverse();
    for (const index of order) {
      const slice = options.buffer.subarray(index * chunkSize, Math.min((index + 1) * chunkSize, options.buffer.length));
      const put = await call('PUT', `/uploads/${sessionId}/chunks/${index}`, {
        token,
        rawBody: slice,
        headers: { 'content-type': 'application/octet-stream' },
      });
      if (put.status !== 200) {
        throw new Error(`chunk ${index} failed: ${put.status} ${put.text}`);
      }
    }
    const { complete, upload } = await completeAndWait(token, sessionId);
    return { sessionId, session: started.body.session, complete, upload };
  }

  async function adminScalar<T = string>(sqlText: string, params: unknown[] = []): Promise<T> {
    const result = await adminDb.pool.query(sqlText, params);
    return Object.values(result.rows[0] ?? {})[0] as T;
  }

  try {
    await clearRateLimits();
    console.log('\nPhase 2 verification (courses, storage & materials):');

    const owner = await signup('Phase2 Owner', 'p2-owner');
    await clearRateLimits();
    const createA = await call('POST', '/institutions', {
      token: owner.token,
      body: { name: `Phase2 Academy ${suffix}`, timezone: 'Asia/Dhaka' },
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

    const ownerB = await signup('Phase2 Other Owner', 'p2-owner-b');
    await clearRateLimits();
    const createB = await call('POST', '/institutions', {
      token: ownerB.token,
      body: { name: `Phase2 Other ${suffix}`, timezone: 'Asia/Dhaka' },
    });
    check('owner creates institution B', createB.status === 201, createB.body);
    const instB = createB.body.institution.id as string;
    createdInstitutionIds.push(instB);
    const ownerBToken = await switchTo(ownerB.token, instB);

    await clearRateLimits();
    const teacher = await signup('Phase2 Teacher', 'p2-teacher');
    const student = await signup('Phase2 Student', 'p2-student');
    await addMembership(instA, teacher.userId, 'teacher');
    await addMembership(instA, student.userId, 'student');
    await clearRateLimits();
    const teacherToken = await switchTo(teacher.token, instA);
    const studentToken = await switchTo(student.token, instA);
    check('teacher/student memberships can switch into institution A', Boolean(teacherToken && studentToken));

    // --- 1. Courses, sections, staff, enrollments, calendar -------------------
    console.log('\nCourses & sections:');

    const sessionCreate = await call('POST', '/academic/sessions', {
      token: ownerToken,
      body: { name: `Session ${suffix}`, startsOn: '2026-01-01', endsOn: '2026-12-31', isActive: true },
    });
    check(
      'POST /academic/sessions creates an active session',
      sessionCreate.status === 201 && sessionCreate.body?.isActive === true,
      sessionCreate.body,
    );
    const sessionId = sessionCreate.body.id as string;
    const sessionDup = await call('POST', '/academic/sessions', {
      token: ownerToken,
      body: { name: `Session ${suffix}`, startsOn: '2026-01-01', endsOn: '2026-12-31' },
    });
    check('duplicate academic session name returns 409', sessionDup.status === 409, sessionDup.body);
    const badSessionDates = await call('POST', '/academic/sessions', {
      token: ownerToken,
      body: { name: `Bad Dates ${suffix}`, startsOn: '2026-12-31', endsOn: '2026-01-01' },
    });
    check('academic session with endsOn before startsOn returns 400', badSessionDates.status === 400);
    const sessionPatch = await call('PATCH', `/academic/sessions/${sessionId}`, {
      token: ownerToken,
      body: { name: `Session ${suffix} Updated` },
    });
    check(
      'PATCH /academic/sessions/:id updates the session',
      sessionPatch.status === 200 && sessionPatch.body?.name === `Session ${suffix} Updated`,
      sessionPatch.body,
    );
    const sessionList = await call('GET', '/academic/sessions', { token: ownerToken });
    const sessionsListed = (sessionList.body?.sessions ?? []).map((row: any) => row.id);
    check(
      'GET /academic/sessions lists the created session',
      sessionList.status === 200 && sessionsListed.includes(sessionId),
      sessionList.body,
    );
    const teacherSessionCreate = await call('POST', '/academic/sessions', {
      token: teacherToken,
      body: { name: 'Forbidden Session', startsOn: '2026-01-01', endsOn: '2026-12-31' },
    });
    check(
      'teacher cannot create institution-wide academic sessions (403)',
      teacherSessionCreate.status === 403,
      teacherSessionCreate.body,
    );

    const courseCreate = await call('POST', '/courses', {
      token: ownerToken,
      body: { code: `PHY-${suffix}`, title: 'Physics', description: 'Mechanics & waves' },
    });
    check(
      'POST /courses creates a course',
      courseCreate.status === 201 && courseCreate.body?.code === `PHY-${suffix}`,
      courseCreate.body,
    );
    const courseId = courseCreate.body.id as string;
    const courseDup = await call('POST', '/courses', {
      token: ownerToken,
      body: { code: `PHY-${suffix}`, title: 'Duplicate' },
    });
    check('duplicate course code returns 409', courseDup.status === 409, courseDup.body);
    const coursePatch = await call('PATCH', `/courses/${courseId}`, {
      token: ownerToken,
      body: { title: 'Physics I' },
    });
    check(
      'PATCH /courses/:id updates a course',
      coursePatch.status === 200 && coursePatch.body?.title === 'Physics I',
      coursePatch.body,
    );
    const teacherCourseCreate = await call('POST', '/courses', {
      token: teacherToken,
      body: { code: 'NOPE', title: 'Forbidden' },
    });
    check(
      'teacher own_sections course:manage scope cannot create an institution-wide course',
      teacherCourseCreate.status === 403,
      teacherCourseCreate.body,
    );
    const courseListTeacher = await call('GET', '/courses', { token: teacherToken });
    check(
      'GET /courses lists tenant courses for members',
      courseListTeacher.status === 200 &&
        (courseListTeacher.body?.courses ?? []).some((row: any) => row.id === courseId),
      courseListTeacher.body,
    );
    const throwawayCourse = await call('POST', '/courses', {
      token: ownerToken,
      body: { code: `TMP-${suffix}`, title: 'Throwaway' },
    });
    const throwawayId = throwawayCourse.body.id as string;
    const throwawayDelete = await call('DELETE', `/courses/${throwawayId}`, { token: ownerToken });
    check('DELETE /courses/:id removes an unused course (204)', throwawayDelete.status === 204);

    const sectionCreate = await call('POST', '/sections', {
      token: ownerToken,
      body: { courseId, name: 'Batch A', capacity: 30, branchId: branchA },
    });
    check(
      'POST /sections creates a section in the active session',
      sectionCreate.status === 201 &&
        sectionCreate.body?.academicSessionId === sessionId &&
        sectionCreate.body?.branchId === branchA &&
        sectionCreate.body?.capacity === 30,
      sectionCreate.body,
    );
    const section1 = sectionCreate.body.id as string;
    const sectionDup = await call('POST', '/sections', {
      token: ownerToken,
      body: { courseId, name: 'Batch A', academicSessionId: sessionId },
    });
    check('duplicate section name in course+session returns 409', sectionDup.status === 409, sectionDup.body);
    const sectionCreate2 = await call('POST', '/sections', {
      token: ownerToken,
      body: { courseId, name: 'Batch B', academicSessionId: sessionId },
    });
    check('owner creates a second section', sectionCreate2.status === 201, sectionCreate2.body);
    const section2 = sectionCreate2.body.id as string;

    const beforeAssignment = await call('GET', '/sections', { token: teacherToken });
    check(
      'teacher sees no sections before being assigned (ABAC visibility)',
      beforeAssignment.status === 200 && beforeAssignment.body?.sections?.length === 0,
      beforeAssignment.body,
    );
    const studentBefore = await call('GET', '/sections', { token: studentToken });
    check(
      'student sees no sections before enrollment',
      studentBefore.status === 200 && studentBefore.body?.sections?.length === 0,
      studentBefore.body,
    );

    const addTeacher = await call('POST', `/sections/${section1}/staff`, {
      token: ownerToken,
      body: { userId: teacher.userId, role: 'teacher' },
    });
    check(
      'POST /sections/:id/staff assigns a teacher',
      addTeacher.status === 201 &&
        addTeacher.body?.userId === teacher.userId &&
        addTeacher.body?.role === 'teacher',
      addTeacher.body,
    );
    const addTeacherAgain = await call('POST', `/sections/${section1}/staff`, {
      token: ownerToken,
      body: { email: teacher.email, role: 'teacher' },
    });
    check(
      're-adding the same section staff member is idempotent',
      addTeacherAgain.status === 201 && addTeacherAgain.body?.id === addTeacher.body.id,
      addTeacherAgain.body,
    );
    const staffList = await call('GET', `/sections/${section1}/staff`, { token: ownerToken });
    check(
      'GET /sections/:id/staff lists the teacher',
      staffList.status === 200 &&
        (staffList.body?.staff ?? []).some((row: any) => row.userId === teacher.userId),
      staffList.body,
    );

    const enroll = await call('POST', `/sections/${section1}/enrollments`, {
      token: ownerToken,
      body: { studentUserId: student.userId, rollNumber: `R-${suffix}` },
    });
    check(
      'POST /sections/:id/enrollments enrolls a student',
      enroll.status === 201 &&
        enroll.body?.studentUserId === student.userId &&
        enroll.body?.status === 'active',
      enroll.body,
    );
    const enrollNonStudent = await call('POST', `/sections/${section1}/enrollments`, {
      token: ownerToken,
      body: { studentUserId: teacher.userId },
    });
    check(
      'enrolling a non-student member is rejected (400)',
      enrollNonStudent.status === 400,
      enrollNonStudent.body,
    );
    const enrollList = await call('GET', `/sections/${section1}/enrollments`, { token: ownerToken });
    check(
      'GET /sections/:id/enrollments lists the enrolled student',
      enrollList.status === 200 &&
        (enrollList.body?.enrollments ?? []).some(
          (row: any) => row.studentUserId === student.userId && row.rollNumber === `R-${suffix}`,
        ),
      enrollList.body,
    );
    const enrollPatch = await call(
      'PATCH',
      `/sections/${section1}/enrollments/${student.userId}`,
      { token: ownerToken, body: { rollNumber: `R2-${suffix}` } },
    );
    check(
      'PATCH enrollment updates the roll number',
      enrollPatch.status === 200 && enrollPatch.body?.rollNumber === `R2-${suffix}`,
      enrollPatch.body,
    );

    const teacherSections = await call('GET', '/sections', { token: teacherToken });
    check(
      'teacher sees only the assigned section (own_sections)',
      teacherSections.status === 200 &&
        teacherSections.body?.sections?.length === 1 &&
        teacherSections.body.sections[0].id === section1,
      teacherSections.body,
    );
    const studentSections = await call('GET', '/sections', { token: studentToken });
    check(
      'student sees only the enrolled section (enrolled)',
      studentSections.status === 200 &&
        studentSections.body?.sections?.length === 1 &&
        studentSections.body.sections[0].id === section1,
      studentSections.body,
    );
    const ownerSections = await call('GET', '/sections', { token: ownerToken });
    check(
      'owner sees both sections',
      ownerSections.status === 200 && ownerSections.body?.sections?.length === 2,
      ownerSections.body,
    );
    const teacherOtherSection = await call('GET', `/sections/${section2}`, { token: teacherToken });
    check(
      'teacher gets 404 for a section outside their visibility',
      teacherOtherSection.status === 404,
      teacherOtherSection.body,
    );
    const studentOwnSection = await call('GET', `/sections/${section1}`, { token: studentToken });
    check(
      'student gets section details for the enrolled section',
      studentOwnSection.status === 200 && studentOwnSection.body?.section?.id === section1,
      studentOwnSection.body,
    );
    const teacherPatchOwn = await call('PATCH', `/sections/${section1}`, {
      token: teacherToken,
      body: { capacity: 45 },
    });
    check(
      'teacher with course:manage own_sections can update their section',
      teacherPatchOwn.status === 200 && teacherPatchOwn.body?.capacity === 45,
      teacherPatchOwn.body,
    );
    const teacherPatchOther = await call('PATCH', `/sections/${section2}`, {
      token: teacherToken,
      body: { capacity: 99 },
    });
    check(
      'teacher cannot update a section they do not teach (403)',
      teacherPatchOther.status === 403,
      teacherPatchOther.body,
    );
    const studentPatch = await call('PATCH', `/sections/${section1}`, {
      token: studentToken,
      body: { capacity: 99 },
    });
    check('student cannot update sections (403)', studentPatch.status === 403, studentPatch.body);
    const crossTenantSection = await call('GET', `/sections/${section1}`, { token: ownerBToken });
    check(
      'another institution owner gets 404 for institution A section (RLS)',
      crossTenantSection.status === 404,
      crossTenantSection.body,
    );

    const holidayCreate = await call('POST', '/calendar-days', {
      token: ownerToken,
      body: { day: '2026-03-26', kind: 'holiday', note: 'Independence Day' },
    });
    check(
      'POST /calendar-days creates a holiday',
      holidayCreate.status === 201 && holidayCreate.body?.kind === 'holiday',
      holidayCreate.body,
    );
    const holidayUpsert = await call('POST', '/calendar-days', {
      token: ownerToken,
      body: { day: '2026-03-26', kind: 'exam_week', note: 'Changed' },
    });
    check(
      'POST /calendar-days upserts an existing day',
      holidayUpsert.status === 201 &&
        holidayUpsert.body?.id === holidayCreate.body.id &&
        holidayUpsert.body?.kind === 'exam_week',
      holidayUpsert.body,
    );
    const calendarList = await call('GET', '/calendar-days?from=2026-03-01&to=2026-03-31', {
      token: studentToken,
    });
    check(
      'GET /calendar-days filters by date range',
      calendarList.status === 200 &&
        calendarList.body?.days?.length === 1 &&
        calendarList.body.days[0].day === '2026-03-26',
      calendarList.body,
    );
    const calendarForbidden = await call('POST', '/calendar-days', {
      token: teacherToken,
      body: { day: '2026-04-01', kind: 'holiday' },
    });
    check('teacher cannot manage institution calendar days (403)', calendarForbidden.status === 403);
    const calendarDelete = await call('DELETE', '/calendar-days/2026-03-26', { token: ownerToken });
    check('DELETE /calendar-days/:day removes the day (204)', calendarDelete.status === 204);
    const calendarAfter = await call('GET', '/calendar-days', { token: ownerToken });
    check(
      'calendar day is gone after delete',
      calendarAfter.status === 200 && calendarAfter.body?.days?.length === 0,
      calendarAfter.body,
    );

    const courseAudit = await adminDb.pool.query<{ action: string }>(
      `select action from audit_logs where institution_id = $1
        and action = any($2::text[])`,
      [instA, ['course.create', 'section.create', 'section_staff.add', 'enrollment.add', 'academic_session.create']],
    );
    const auditActions = new Set(courseAudit.rows.map((row) => row.action));
    check(
      'course/section/staff/enrollment/session actions are audited',
      ['course.create', 'section.create', 'section_staff.add', 'enrollment.add', 'academic_session.create'].every(
        (action) => auditActions.has(action),
      ),
      [...auditActions],
    );

    // --- 2. Storage quota, upload validation and chunked uploads --------------
    console.log('\nStorage, uploads & quarantine:');

    const quotaStart = await call('GET', '/storage/quota', { token: ownerToken });
    check(
      'GET /storage/quota reports quota, used and reserved bytes',
      quotaStart.status === 200 &&
        quotaStart.body?.quotaBytes === 5368709120 &&
        quotaStart.body?.usedBytes === 0 &&
        quotaStart.body?.reservedBytes === 0 &&
        quotaStart.body?.availableBytes === 5368709120,
      quotaStart.body,
    );

    const badExt = await startUpload(teacherToken, {
      context: 'lesson',
      sectionId: section1,
      filename: 'malware.exe',
      sizeBytes: 1024,
    });
    check(
      'starting an upload with a disallowed extension returns 415',
      badExt.status === 415 && badExt.body?.code === 'unsupported_file_type',
      badExt.body,
    );
    const tooLarge = await startUpload(teacherToken, {
      context: 'lesson',
      sectionId: section1,
      filename: 'huge.pdf',
      sizeBytes: 5 * 1024 * 1024 * 1024,
    });
    check(
      'starting an upload over the context size limit returns 413',
      tooLarge.status === 413 && tooLarge.body?.code === 'file_too_large',
      tooLarge.body,
    );
    const avatarTooLarge = await startUpload(teacherToken, {
      context: 'avatar',
      filename: 'me.png',
      sizeBytes: 6 * 1024 * 1024,
    });
    check(
      'avatar context enforces its smaller 5 MB limit (413)',
      avatarTooLarge.status === 413 && avatarTooLarge.body?.code === 'file_too_large',
      avatarTooLarge.body,
    );
    const missingSection = await startUpload(teacherToken, {
      context: 'lesson',
      filename: 'notes.pdf',
      sizeBytes: 1024,
    });
    check('lesson uploads require a sectionId (400)', missingSection.status === 400, missingSection.body);
    const teacherOtherUpload = await startUpload(teacherToken, {
      context: 'lesson',
      sectionId: section2,
      filename: 'notes.pdf',
      sizeBytes: 1024,
    });
    check(
      'teacher cannot upload to a section they do not teach (403)',
      teacherOtherUpload.status === 403 && teacherOtherUpload.body?.code === 'permission_denied',
      teacherOtherUpload.body,
    );
    const studentLessonUpload = await startUpload(studentToken, {
      context: 'lesson',
      sectionId: section1,
      filename: 'notes.pdf',
      sizeBytes: 1024,
    });
    check(
      'student cannot start a lesson upload (403)',
      studentLessonUpload.status === 403 && studentLessonUpload.body?.code === 'permission_denied',
      studentLessonUpload.body,
    );
    const quotaAfterRejects = await adminScalar<number>(
      'select storage_reserved_bytes::int as r from institutions where id = $1',
      [instA],
    );
    check('rejected upload starts do not leak quota reservations', Number(quotaAfterRejects) === 0, quotaAfterRejects);

    // Clean 2-chunk PDF (default 8 MB chunks => 8.5 MB fixture) uploaded out of order.
    const cleanPdf = makePdf(`clean-${suffix}`, 8 * 1024 * 1024 + 256 * 1024);
    const cleanSha = sha256(cleanPdf);
    const banglaName = 'ক্লাস ১ - রসায়ন নোট.pdf';
    const startedClean = await startUpload(teacherToken, {
      context: 'lesson',
      sectionId: section1,
      filename: banglaName,
      sizeBytes: cleanPdf.length,
      mimeType: 'application/pdf',
      expectedSha256: cleanSha,
    });
    check(
      'upload session uses 8 MB chunks and computes totalChunks',
      startedClean.status === 201 &&
        startedClean.body?.session?.chunkSizeBytes === 8 * 1024 * 1024 &&
        startedClean.body?.session?.totalChunks === 2,
      startedClean.body,
    );
    const cleanSessionId = startedClean.body.session.id as string;
    const chunkSize = startedClean.body.session.chunkSizeBytes as number;
    const chunk0 = cleanPdf.subarray(0, chunkSize);
    const chunk1 = cleanPdf.subarray(chunkSize);
    const putChunk1 = await call('PUT', `/uploads/${cleanSessionId}/chunks/1`, {
      token: teacherToken,
      rawBody: chunk1,
      headers: { 'content-type': 'application/octet-stream' },
    });
    check(
      'chunk 1 uploads out of order',
      putChunk1.status === 200 &&
        putChunk1.body?.chunkIndex === 1 &&
        JSON.stringify(putChunk1.body?.receivedChunks) === JSON.stringify([1]),
      putChunk1.body,
    );
    const midStatus = await call('GET', `/uploads/${cleanSessionId}`, { token: teacherToken });
    check(
      'GET /uploads/:id shows resumable progress (chunk bitmap)',
      midStatus.status === 200 &&
        JSON.stringify(midStatus.body?.session?.receivedChunks) === JSON.stringify([1]) &&
        midStatus.body?.session?.status === 'open',
      midStatus.body,
    );
    const prematureComplete = await call('POST', `/uploads/${cleanSessionId}/complete`, {
      token: teacherToken,
    });
    check(
      'completing with missing chunks returns 400 incomplete_upload',
      prematureComplete.status === 400 &&
        prematureComplete.body?.code === 'incomplete_upload' &&
        Array.isArray(prematureComplete.body?.missingChunks) &&
        prematureComplete.body.missingChunks[0] === 0,
      prematureComplete.body,
    );
    const putChunk0 = await call('PUT', `/uploads/${cleanSessionId}/chunks/0`, {
      token: teacherToken,
      rawBody: chunk0,
      headers: { 'content-type': 'application/octet-stream' },
    });
    check(
      'chunk 0 completes the chunk set',
      putChunk0.status === 200 && putChunk0.body?.complete === true,
      putChunk0.body,
    );
    const studentPeek = await call('GET', `/uploads/${cleanSessionId}`, { token: studentToken });
    check('another user cannot read an upload session (404)', studentPeek.status === 404);
    const completedClean = await completeAndWait(teacherToken, cleanSessionId);
    check(
      'POST /uploads/:id/complete verifies SHA-256/magic and promotes a clean upload',
      completedClean.complete.status === 200 &&
        completedClean.upload?.status === 'clean' &&
        completedClean.upload?.sha256 === cleanSha &&
        completedClean.upload?.mimeType === 'application/pdf' &&
        completedClean.upload?.blobId &&
        !('storageKey' in completedClean.upload) &&
        /clean/i.test(completedClean.upload?.scanNote ?? ''),
      { complete: completedClean.complete.body, upload: completedClean.upload },
    );
    const repeatComplete = await call('POST', `/uploads/${cleanSessionId}/complete`, {
      token: teacherToken,
    });
    check(
      'repeating complete is idempotent (alreadyCompleted)',
      repeatComplete.status === 200 &&
        repeatComplete.body?.alreadyCompleted === true &&
        repeatComplete.body?.upload?.id === completedClean.upload.id,
      repeatComplete.body,
    );
    const cleanUploadId = completedClean.upload.id as string;
    const blobKey = await adminScalar<string>(
      'select storage_key from storage_blobs where institution_id = $1 and sha256 = $2',
      [instA, cleanSha],
    );
    check(
      'content-addressable blob key is blobs/ab/cd/<sha256>',
      blobKey === `blobs/${cleanSha.slice(0, 2)}/${cleanSha.slice(2, 4)}/${cleanSha}` && existsSync(path.join(process.env.STORAGE_LOCAL_ROOT as string, blobKey)),
      blobKey,
    );
    check(
      'quarantine object was promoted away',
      !(await storage.driver.exists(`quarantine/${instA}/${cleanSessionId}`)),
    );
    check(
      'zero-reference blob is created orphaned awaiting a material reference',
      (await adminScalar<number>(
        'select ref_count from storage_blobs where institution_id = $1 and sha256 = $2',
        [instA, cleanSha],
      )) === 0 &&
        (await adminScalar<string | null>(
          'select orphaned_at::text from storage_blobs where institution_id = $1 and sha256 = $2',
          [instA, cleanSha],
        )) !== null,
    );
    const quotaAfterClean = await call('GET', '/storage/quota', { token: ownerToken });
    check(
      'quota reservation converts to used bytes for the new blob',
      quotaAfterClean.status === 200 &&
        quotaAfterClean.body?.usedBytes === cleanPdf.length &&
        quotaAfterClean.body?.reservedBytes === 0,
      quotaAfterClean.body,
    );

    // Publish as material.
    const materialCreate = await call('POST', '/materials', {
      token: teacherToken,
      body: {
        uploadId: cleanUploadId,
        sectionId: section1,
        title: 'রসায়ন নোট ১',
        description: 'Chapter 1 notes',
      },
    });
    check(
      'POST /materials publishes a clean upload to the section',
      materialCreate.status === 201 &&
        materialCreate.body?.status === 'clean' &&
        materialCreate.body?.sha256 === cleanSha,
      materialCreate.body,
    );
    const material1 = materialCreate.body.id as string;
    const materialDup = await call('POST', '/materials', {
      token: teacherToken,
      body: { uploadId: cleanUploadId, sectionId: section1, title: 'Duplicate' },
    });
    check('publishing the same upload twice returns 409', materialDup.status === 409, materialDup.body);
    const studentPublish = await call('POST', '/materials', {
      token: studentToken,
      body: { uploadId: cleanUploadId, sectionId: section1, title: 'Nope' },
    });
    check('student cannot publish materials (403)', studentPublish.status === 403, studentPublish.body);
    check(
      'material reference increments blob ref-count and clears orphan marker',
      (await adminScalar<number>(
        'select ref_count from storage_blobs where institution_id = $1 and sha256 = $2',
        [instA, cleanSha],
      )) === 1 &&
        (await adminScalar<string | null>(
          'select orphaned_at::text from storage_blobs where institution_id = $1 and sha256 = $2',
          [instA, cleanSha],
        )) === null,
    );

    // Magic-byte rejection.
    const fakePdf = Buffer.from('this is not a pdf file', 'utf8');
    const fakeUpload = await uploadBuffer(teacherToken, {
      sectionId: section1,
      filename: 'fake.pdf',
      buffer: fakePdf,
    });
    check(
      'a file whose bytes do not match its extension is rejected (415) and quarantined object removed',
      fakeUpload.complete.status === 415 &&
        fakeUpload.complete.body?.code === 'unsupported_file_type' &&
        !(await storage.driver.exists(`quarantine/${instA}/${fakeUpload.sessionId}`)),
      fakeUpload.complete.body,
    );
    const fakeStatus = await call('GET', `/uploads/${fakeUpload.sessionId}`, { token: teacherToken });
    check(
      'rejected magic upload aborts the session and releases its quota reservation',
      fakeStatus.status === 200 &&
        fakeStatus.body?.session?.status === 'aborted' &&
        fakeStatus.body?.upload === null &&
        (await adminScalar<number>(
          'select storage_reserved_bytes::int as r from institutions where id = $1',
          [instA],
        )) === 0,
      fakeStatus.body,
    );
    const fakeUploadRowCount = await adminScalar<number>(
      'select count(*)::int as n from uploads where upload_session_id = $1',
      [fakeUpload.sessionId],
    );
    check('rejected magic upload creates no uploads row', Number(fakeUploadRowCount) === 0);

    // Checksum mismatch.
    const mismatchPdf = makePdf(`mismatch-${suffix}`);
    const mismatch = await uploadBuffer(teacherToken, {
      sectionId: section1,
      filename: 'mismatch.pdf',
      buffer: mismatchPdf,
      expectedSha256: '0'.repeat(64),
    });
    check(
      'declared expectedSha256 mismatch rejects the upload (400 checksum_mismatch)',
      mismatch.complete.status === 400 && mismatch.complete.body?.code === 'checksum_mismatch',
      mismatch.complete.body,
    );
    const mismatchStatus = await call('GET', `/uploads/${mismatch.sessionId}`, { token: teacherToken });
    check(
      'checksum mismatch aborts session and deletes quarantine data',
      mismatchStatus.body?.session?.status === 'aborted' &&
        !(await storage.driver.exists(`quarantine/${instA}/${mismatch.sessionId}`)),
      mismatchStatus.body,
    );

    // Chunk size validation keeps the session resumable after a bad chunk request.
    const badChunkStart = await startUpload(teacherToken, {
      context: 'lesson',
      sectionId: section1,
      filename: 'bad-chunk.pdf',
      sizeBytes: chunkSize + 100,
    });
    const badChunkSession = badChunkStart.body.session.id as string;
    const shortChunk = await call('PUT', `/uploads/${badChunkSession}/chunks/0`, {
      token: teacherToken,
      rawBody: Buffer.alloc(10, 0x61),
      headers: { 'content-type': 'application/octet-stream' },
    });
    check(
      'a chunk with the wrong byte length is rejected (400 invalid_chunk_size)',
      shortChunk.status === 400 && shortChunk.body?.code === 'invalid_chunk_size',
      shortChunk.body,
    );
    const badChunkStatus = await call('GET', `/uploads/${badChunkSession}`, { token: teacherToken });
    check(
      'session remains open with no chunk recorded after a bad chunk',
      badChunkStatus.body?.session?.status === 'open' &&
        badChunkStatus.body?.session?.receivedChunks?.length === 0,
      badChunkStatus.body,
    );
    const badChunkAbort = await call('DELETE', `/uploads/${badChunkSession}`, { token: teacherToken });
    check('aborting the open session returns 204', badChunkAbort.status === 204, badChunkAbort.body);

    // Dedupe: same content uploaded again with reversed chunks.
    const dedupeUpload = await uploadBuffer(teacherToken, {
      sectionId: section1,
      filename: 'ক্লাস ১ - রসায়ন নোট (copy).pdf',
      buffer: cleanPdf,
      expectedSha256: cleanSha,
      reverseChunks: true,
    });
    check(
      're-uploading identical content deduplicates to the existing blob',
      dedupeUpload.complete.status === 200 &&
        dedupeUpload.upload?.status === 'clean' &&
        dedupeUpload.upload?.sha256 === cleanSha,
      { complete: dedupeUpload.complete.body, upload: dedupeUpload.upload },
    );
    const quotaAfterDedupe = await call('GET', '/storage/quota', { token: ownerToken });
    check(
      'deduplicated clean upload does not charge used bytes again',
      quotaAfterDedupe.body?.usedBytes === cleanPdf.length &&
        quotaAfterDedupe.body?.reservedBytes === 0,
      quotaAfterDedupe.body,
    );
    const blobCount = await adminScalar<number>(
      'select count(*)::int as n from storage_blobs where institution_id = $1 and sha256 = $2',
      [instA, cleanSha],
    );
    check('only one blob row exists for identical content', Number(blobCount) === 1);
    const material2Create = await call('POST', '/materials', {
      token: teacherToken,
      body: { uploadId: dedupeUpload.upload.id, sectionId: section1, title: 'রসায়ন নোট ২' },
    });
    check('second upload publishes as a second material sharing the blob', material2Create.status === 201, material2Create.body);
    const material2 = material2Create.body.id as string;
    check(
      'two materials reference the same blob (ref_count = 2)',
      (await adminScalar<number>(
        'select ref_count from storage_blobs where institution_id = $1 and sha256 = $2',
        [instA, cleanSha],
      )) === 2,
    );

    // --- 3. Materials listing, viewer metadata and Range/ETag/Unicode downloads
    console.log('\nMaterials & downloads:');

    const studentMaterials = await call('GET', '/materials', { token: studentToken });
    check(
      'student lists visible materials for the enrolled section',
      studentMaterials.status === 200 &&
        studentMaterials.body?.materials?.length === 2 &&
        studentMaterials.body.materials.every((row: any) => !('storageKey' in row)),
      studentMaterials.body,
    );
    const studentFiltered = await call('GET', `/materials?sectionId=${section1}`, {
      token: studentToken,
    });
    check(
      'GET /materials?sectionId filters materials',
      studentFiltered.status === 200 && studentFiltered.body?.materials?.length === 2,
      studentFiltered.body,
    );
    const teacherLibrary = await call('GET', '/materials?uploadedByMe=true', {
      token: teacherToken,
    });
    check(
      'teacher library filter shows materials uploaded by the caller',
      teacherLibrary.status === 200 &&
        teacherLibrary.body?.materials?.length === 2 &&
        teacherLibrary.body.materials.every((row: any) => row.uploadedByUserId === teacher.userId),
      teacherLibrary.body,
    );
    const studentLibrary = await call('GET', '/materials?uploadedByMe=true', {
      token: studentToken,
    });
    check(
      'uploadedByMe=true is empty for a student who uploaded nothing',
      studentLibrary.status === 200 && studentLibrary.body?.materials?.length === 0,
      studentLibrary.body,
    );
    const materialMeta = await call('GET', `/materials/${material1}`, { token: studentToken });
    check(
      'GET /materials/:id returns viewer metadata (mime, size, sha)',
      materialMeta.status === 200 &&
        materialMeta.body?.material?.mimeType === 'application/pdf' &&
        materialMeta.body?.material?.sizeBytes === cleanPdf.length &&
        materialMeta.body?.material?.sectionName === 'Batch A',
      materialMeta.body,
    );
    const otherTenantMaterial = await call('GET', `/materials/${material1}`, {
      token: ownerBToken,
    });
    check(
      'another tenant gets 404 for the material (RLS)',
      otherTenantMaterial.status === 404,
      otherTenantMaterial.body,
    );
    const otherTenantList = await call('GET', '/materials', { token: ownerBToken });
    check(
      'another tenant lists zero materials',
      otherTenantList.status === 200 && otherTenantList.body?.materials?.length === 0,
      otherTenantList.body,
    );

    const download = await call('GET', `/materials/${material1}/download`, { token: studentToken });
    const disposition = download.headers.get('content-disposition') ?? '';
    const expectedEncoded = encodeURIComponent(banglaName);
    check(
      'student downloads material with 200, trusted PDF content type and exact bytes',
      download.status === 200 &&
        download.headers.get('content-type') === 'application/pdf' &&
        download.headers.get('content-length') === String(cleanPdf.length) &&
        Buffer.from(download.text, 'utf8').equals(cleanPdf),
      {
        status: download.status,
        contentType: download.headers.get('content-type'),
        length: download.headers.get('content-length'),
      },
    );
    check(
      'download headers include ETag, Accept-Ranges, nosniff and RFC 5987 Unicode filename',
      download.headers.get('etag') === `"${cleanSha}"` &&
        download.headers.get('accept-ranges') === 'bytes' &&
        download.headers.get('x-content-type-options') === 'nosniff' &&
        disposition.startsWith('attachment; ') &&
        disposition.includes(`filename*=UTF-8''${expectedEncoded}`) &&
        !/[^\x20-\x7e]/.test(disposition),
      { etag: download.headers.get('etag'), disposition },
    );
    const downloadInline = await call('GET', `/materials/${material1}/download?disposition=inline`, {
      token: studentToken,
    });
    check(
      'disposition=inline switches Content-Disposition for in-browser viewers',
      downloadInline.status === 200 &&
        (downloadInline.headers.get('content-disposition') ?? '').startsWith('inline; '),
    );

    const rangeResponse = await fetch(`${base}/materials/${material1}/download`, {
      headers: { authorization: `Bearer ${studentToken}`, range: 'bytes=0-4' },
    });
    const rangeBody = Buffer.from(await rangeResponse.arrayBuffer());
    check(
      'Range bytes=0-4 returns 206 with Content-Range and the requested slice',
      rangeResponse.status === 206 &&
        rangeBody.toString('ascii') === '%PDF-' &&
        rangeResponse.headers.get('content-range') === `bytes 0-4/${cleanPdf.length}` &&
        rangeResponse.headers.get('content-length') === '5' &&
        rangeResponse.headers.get('accept-ranges') === 'bytes',
      {
        status: rangeResponse.status,
        contentRange: rangeResponse.headers.get('content-range'),
        body: rangeBody.toString('ascii'),
      },
    );
    const suffixResponse = await fetch(`${base}/materials/${material1}/download`, {
      headers: { authorization: `Bearer ${studentToken}`, range: 'bytes=-6' },
    });
    const suffixBody = Buffer.from(await suffixResponse.arrayBuffer());
    check(
      'suffix Range bytes=-6 returns the final bytes',
      suffixResponse.status === 206 &&
        suffixBody.equals(cleanPdf.subarray(cleanPdf.length - 6)) &&
        suffixResponse.headers.get('content-range') ===
          `bytes ${cleanPdf.length - 6}-${cleanPdf.length - 1}/${cleanPdf.length}`,
      { status: suffixResponse.status, body: suffixBody.toString('utf8') },
    );
    const unknownRange = await call('GET', `/materials/${material1}/download`, {
      token: studentToken,
      headers: { range: `bytes=${cleanPdf.length}-` },
    });
    check(
      'unsatisfiable Range returns 416 problem+json with Content-Range: bytes */size',
      unknownRange.status === 416 &&
        unknownRange.body?.code === 'range_not_satisfiable' &&
        unknownRange.headers.get('content-range') === `bytes */${cleanPdf.length}` &&
        (unknownRange.headers.get('content-type') ?? '').includes('application/problem+json'),
      { status: unknownRange.status, body: unknownRange.body, contentRange: unknownRange.headers.get('content-range') },
    );
    const notModified = await call('GET', `/materials/${material1}/download`, {
      token: studentToken,
      headers: { 'if-none-match': `W/"${cleanSha}"` },
    });
    check(
      'If-None-Match with a matching weak ETag returns 304',
      notModified.status === 304 && notModified.text.length === 0,
      { status: notModified.status, text: notModified.text },
    );

    // Cross-section visibility for materials.
    const section2Pdf = makePdf(`section2-${suffix}`);
    const section2Upload = await uploadBuffer(ownerToken, {
      sectionId: section2,
      filename: 'batch-b.pdf',
      buffer: section2Pdf,
    });
    check(
      'owner uploads a clean material to section 2',
      section2Upload.upload?.status === 'clean',
      section2Upload.upload,
    );
    const section2Material = await call('POST', '/materials', {
      token: ownerToken,
      body: { uploadId: section2Upload.upload.id, sectionId: section2, title: 'Batch B notes' },
    });
    check('owner publishes section 2 material', section2Material.status === 201, section2Material.body);
    const section2MaterialId = section2Material.body.id as string;
    const studentOtherMaterial = await call('GET', `/materials/${section2MaterialId}`, {
      token: studentToken,
    });
    const teacherOtherMaterial = await call('GET', `/materials/${section2MaterialId}/download`, {
      token: teacherToken,
    });
    check(
      'student and unassigned teacher cannot access another section material (404)',
      studentOtherMaterial.status === 404 && teacherOtherMaterial.status === 404,
      { student: studentOtherMaterial.body, teacher: teacherOtherMaterial.body },
    );
    const studentListAfter = await call('GET', '/materials', { token: studentToken });
    check(
      'student material list excludes section 2',
      studentListAfter.body?.materials?.every((row: any) => row.sectionId === section1),
      studentListAfter.body,
    );

    // --- 4. Quarantine infection flow (lesson + submission) -------------------
    console.log('\nQuarantine & infected notifications:');

    const eicarLessonBuffer = makeEicarPdf(`lesson-${suffix}`);
    const infectedLesson = await uploadBuffer(teacherToken, {
      context: 'lesson',
      sectionId: section1,
      filename: 'infected.pdf',
      buffer: eicarLessonBuffer,
    });
    check(
      'EICAR PDF upload is detected as infected by the quarantine scanner',
      infectedLesson.complete.status === 200 &&
        infectedLesson.upload?.status === 'infected' &&
        /infected|eicar/i.test(infectedLesson.upload?.scanNote ?? '') &&
        infectedLesson.upload?.blobId === null,
      { complete: infectedLesson.complete.body, upload: infectedLesson.upload },
    );
    check(
      'infected lesson upload never reaches blob storage and its quarantine object is deleted',
      !(await storage.driver.exists(`quarantine/${instA}/${infectedLesson.sessionId}`)) &&
        !(await storage.driver.exists(`quarantine/${instA}/${infectedLesson.sessionId}/blob`)),
    );
    const publishInfected = await call('POST', '/materials', {
      token: teacherToken,
      body: { uploadId: infectedLesson.upload.id, sectionId: section1, title: 'Infected' },
    });
    check(
      'an infected upload cannot be published as a material (409)',
      publishInfected.status === 409 && publishInfected.body?.code === 'upload_not_clean',
      publishInfected.body,
    );
    const infectedNotice = await adminDb.pool.query<{ action: string; metadata: any }>(
      `select action, metadata from audit_logs
        where institution_id = $1 and entity_id = $2
          and action = any($3::text[])`,
      [instA, infectedLesson.upload.id, ['media.upload_infected', 'media.infected_notification']],
    );
    const infectedActions = new Map(infectedNotice.rows.map((row) => [row.action, row.metadata]));
    check(
      'infected lesson audit records immediately notify the uploader',
      infectedActions.has('media.upload_infected') &&
        infectedActions.has('media.infected_notification') &&
        infectedActions.get('media.infected_notification')?.recipientUserId === teacher.userId &&
        infectedActions.get('media.infected_notification')?.immediate === true,
      infectedNotice.rows,
    );

    const eicarSubmissionBuffer = makeEicarPdf(`submission-${suffix}`);
    const infectedSubmission = await uploadBuffer(studentToken, {
      context: 'submission',
      sectionId: section1,
      filename: 'answer.pdf',
      buffer: eicarSubmissionBuffer,
    });
    check(
      'student submission-context upload passes submission:create policy and is scanned',
      infectedSubmission.complete.status === 200 &&
        infectedSubmission.upload?.status === 'infected' &&
        infectedSubmission.upload?.context === 'submission',
      { complete: infectedSubmission.complete.body, upload: infectedSubmission.upload },
    );
    const submissionNotices = await adminDb.pool.query<{ metadata: any }>(
      `select metadata from audit_logs
        where institution_id = $1 and entity_id = $2 and action = 'media.infected_notification'`,
      [instA, infectedSubmission.upload.id],
    );
    check(
      'infected student submission immediately notifies the student with context=submission',
      submissionNotices.rows.length === 1 &&
        submissionNotices.rows[0].metadata?.recipientUserId === student.userId &&
        submissionNotices.rows[0].metadata?.context === 'submission' &&
        submissionNotices.rows[0].metadata?.immediate === true,
      submissionNotices.rows,
    );
    const infectedSubmissionRow = await adminScalar<number>(
      'select count(*)::int as n from uploads where upload_session_id = $1 and status = $2',
      [infectedSubmission.sessionId, 'infected'],
    );
    check('infected submission upload row is persisted as infected', Number(infectedSubmissionRow) === 1);
    const quotaAfterInfections = await call('GET', '/storage/quota', { token: ownerToken });
    check(
      'infected uploads release their quota reservation without charging used bytes',
      quotaAfterInfections.body?.reservedBytes === 0 &&
        quotaAfterInfections.body?.usedBytes === cleanPdf.length + section2Pdf.length,
      quotaAfterInfections.body,
    );

    // --- 5. Ref-counting, deletion and GC after grace period ------------------
    console.log('\nBlob ref-counting & garbage collection:');

    const deleteMaterial2 = await call('DELETE', `/materials/${material2}`, { token: teacherToken });
    check('DELETE /materials/:id soft-deletes a material (204)', deleteMaterial2.status === 204);
    check(
      'deleting one of two materials keeps the blob alive (ref_count = 1)',
      (await adminScalar<number>(
        'select ref_count from storage_blobs where institution_id = $1 and sha256 = $2',
        [instA, cleanSha],
      )) === 1 &&
        (await adminScalar<string | null>(
          'select orphaned_at::text from storage_blobs where institution_id = $1 and sha256 = $2',
          [instA, cleanSha],
        )) === null,
    );
    const studentAfterDelete = await call('GET', `/materials/${material1}`, { token: studentToken });
    check('remaining material is still downloadable after the other is deleted', studentAfterDelete.status === 200);
    const deleteMaterial1 = await call('DELETE', `/materials/${material1}`, { token: teacherToken });
    check('DELETE the last material referencing the blob succeeds', deleteMaterial1.status === 204);
    check(
      'deleting the last material zeroes ref_count and starts the orphan grace timer',
      (await adminScalar<number>(
        'select ref_count from storage_blobs where institution_id = $1 and sha256 = $2',
        [instA, cleanSha],
      )) === 0 &&
        (await adminScalar<string | null>(
          'select orphaned_at::text from storage_blobs where institution_id = $1 and sha256 = $2',
          [instA, cleanSha],
        )) !== null,
    );
    const afterDeleteDownload = await call('GET', `/materials/${material1}/download`, {
      token: studentToken,
    });
    check('deleted material is no longer downloadable (404)', afterDeleteDownload.status === 404);
    const beforeGrace = await housekeeping.cleanupInstitution(instA, new Date());
    check(
      'GC does not delete orphaned blobs inside the grace period',
      beforeGrace.deletedBlobs === 0 &&
        (await storage.driver.exists(blobKey)) &&
        (await adminScalar<number>(
          'select count(*)::int as n from storage_blobs where institution_id = $1 and sha256 = $2',
          [instA, cleanSha],
        )) === 1,
      beforeGrace,
    );
    const afterGrace = await housekeeping.cleanupInstitution(
      instA,
      new Date(Date.now() + 48 * 3_600_000),
    );
    check(
      'GC after the grace period deletes the orphaned blob object and row and frees used bytes',
      afterGrace.deletedBlobs >= 1 &&
        afterGrace.freedBytes >= cleanPdf.length &&
        !(await storage.driver.exists(blobKey)) &&
        (await adminScalar<number>(
          'select count(*)::int as n from storage_blobs where institution_id = $1 and sha256 = $2',
          [instA, cleanSha],
        )) === 0,
      afterGrace,
    );
    const quotaAfterCleanGc = await call('GET', '/storage/quota', { token: ownerToken });
    check(
      'quota used bytes reflect only the remaining section 2 blob',
      quotaAfterCleanGc.body?.usedBytes === section2Pdf.length &&
        quotaAfterCleanGc.body?.reservedBytes === 0,
      quotaAfterCleanGc.body,
    );
    const tombstoneCount = await adminScalar<number>(
      "select count(*)::int as n from lesson_materials where institution_id = $1 and status = 'deleted'",
      [instA],
    );
    check('GC clears soft-deleted material tombstones for the collected blob', Number(tombstoneCount) === 0);
    const gcAudit = await adminScalar<number>(
      "select count(*)::int as n from audit_logs where institution_id = $1 and action = 'media.blob_garbage_collected'",
      [instA],
    );
    check('blob garbage collection is audited', Number(gcAudit) >= 1, gcAudit);

    // Clean up section 2 material so used bytes return to zero.
    const deleteSection2Material = await call('DELETE', `/materials/${section2MaterialId}`, {
      token: ownerToken,
    });
    check('owner deletes section 2 material', deleteSection2Material.status === 204);
    const section2Gc = await housekeeping.cleanupInstitution(
      instA,
      new Date(Date.now() + 48 * 3_600_000),
    );
    check(
      'orphaned section 2 blob is collected and used bytes return to zero',
      section2Gc.deletedBlobs >= 1 &&
        (await adminScalar<number>(
          'select storage_used_bytes::int as u from institutions where id = $1',
          [instA],
        )) === 0,
      section2Gc,
    );

    // --- 6. Abort, expiry housekeeping and quota race -------------------------
    console.log('\nAbort, abandonment & quota race:');

    const abortBuffer = makePdf(`abort-${suffix}`, 64 * 1024);
    const abortStart = await startUpload(teacherToken, {
      context: 'lesson',
      sectionId: section1,
      filename: 'abort.pdf',
      sizeBytes: abortBuffer.length,
    });
    const abortSession = abortStart.body.session.id as string;
    const abortPut = await call('PUT', `/uploads/${abortSession}/chunks/0`, {
      token: teacherToken,
      rawBody: abortBuffer,
      headers: { 'content-type': 'application/octet-stream' },
    });
    check('chunk uploaded before abort is accepted', abortPut.status === 200, abortPut.body);
    check(
      'upload start reserves quota until completion/abort',
      (await adminScalar<number>(
        'select storage_reserved_bytes::int as r from institutions where id = $1',
        [instA],
      )) === abortBuffer.length,
    );
    const abortResponse = await call('DELETE', `/uploads/${abortSession}`, { token: teacherToken });
    check('DELETE /uploads/:id aborts the session (204)', abortResponse.status === 204, abortResponse.body);
    const abortStatus = await call('GET', `/uploads/${abortSession}`, { token: teacherToken });
    check(
      'aborted session status is aborted and reservation is released',
      abortStatus.body?.session?.status === 'aborted' &&
        (await adminScalar<number>(
          'select storage_reserved_bytes::int as r from institutions where id = $1',
          [instA],
        )) === 0,
      abortStatus.body,
    );
    const chunkAfterAbort = await call('PUT', `/uploads/${abortSession}/chunks/0`, {
      token: teacherToken,
      rawBody: abortBuffer,
      headers: { 'content-type': 'application/octet-stream' },
    });
    check(
      'uploading a chunk to an aborted session returns 409',
      chunkAfterAbort.status === 409 && chunkAfterAbort.body?.code === 'upload_session_not_open',
      chunkAfterAbort.body,
    );

    const expireBuffer = makePdf(`expire-${suffix}`, 32 * 1024);
    const expireStart = await startUpload(teacherToken, {
      context: 'lesson',
      sectionId: section1,
      filename: 'expire.pdf',
      sizeBytes: expireBuffer.length,
    });
    const expireSession = expireStart.body.session.id as string;
    const expirePut = await call('PUT', `/uploads/${expireSession}/chunks/0`, {
      token: teacherToken,
      rawBody: expireBuffer,
      headers: { 'content-type': 'application/octet-stream' },
    });
    check('expired-session fixture chunk uploaded', expirePut.status === 200, expirePut.body);
    const expireDriverId = await adminScalar<string>(
      'select driver_upload_id from upload_sessions where id = $1',
      [expireSession],
    );
    await adminDb.pool.query(
      `update upload_sessions set expires_at = now() - interval '1 hour' where id = $1`,
      [expireSession],
    );
    const expiredChunkPut = await call('PUT', `/uploads/${expireSession}/chunks/0`, {
      token: teacherToken,
      rawBody: expireBuffer,
      headers: { 'content-type': 'application/octet-stream' },
    });
    check(
      'a chunk request after expiry returns 410 upload_session_expired',
      expiredChunkPut.status === 410 && expiredChunkPut.body?.code === 'upload_session_expired',
      expiredChunkPut.body,
    );
    const housekeepingResult = await housekeeping.cleanupInstitution(instA, new Date());
    check(
      'housekeeping expires abandoned sessions, releases reservations and removes staged chunks',
      housekeepingResult.expiredSessions >= 1 &&
        (await adminScalar<string>(
          'select status from upload_sessions where id = $1',
          [expireSession],
        )) === 'expired' &&
        (await adminScalar<number>(
          'select storage_reserved_bytes::int as r from institutions where id = $1',
          [instA],
        )) === 0 &&
        !existsSync(path.join(process.env.STORAGE_LOCAL_ROOT as string, '.parts', expireDriverId)),
      { result: housekeepingResult, driverId: expireDriverId },
    );
    const expiredAudit = await adminScalar<number>(
      "select count(*)::int as n from audit_logs where institution_id = $1 and action = 'media.upload_session_expired' and entity_id = $2",
      [instA, expireSession],
    );
    check('session expiry is audited', Number(expiredAudit) === 1, expiredAudit);

    // Quota race: two concurrent upload starts that each fit alone but not together.
    const usedBeforeRace = await adminScalar<number>(
      'select storage_used_bytes::int as u from institutions where id = $1',
      [instA],
    );
    const raceSize = 4 * 1024 * 1024;
    await adminDb.pool.query(
      'update institutions set storage_quota_bytes = $2::text where id = $1',
      [instA, String(usedBeforeRace + raceSize + 2 * 1024 * 1024)],
    );
    const [raceA, raceB] = await Promise.all([
      startUpload(teacherToken, {
        context: 'lesson',
        sectionId: section1,
        filename: 'race-a.pdf',
        sizeBytes: raceSize,
      }),
      startUpload(teacherToken, {
        context: 'lesson',
        sectionId: section1,
        filename: 'race-b.pdf',
        sizeBytes: raceSize,
      }),
    ]);
    const raceStatuses = [raceA.status, raceB.status].sort((a, b) => a - b);
    const loser = raceA.status === 413 ? raceA : raceB;
    const winner = raceA.status === 201 ? raceA : raceB;
    const reservedAfterRace = await adminScalar<number>(
      'select storage_reserved_bytes::int as r from institutions where id = $1',
      [instA],
    );
    check(
      'concurrent upload starts cannot overshoot the storage quota (one 201, one 413)',
      raceStatuses[0] === 201 &&
        raceStatuses[1] === 413 &&
        loser.body?.code === 'storage_quota_exceeded' &&
        Number(reservedAfterRace) === raceSize,
      {
        statuses: [raceA.status, raceB.status],
        loser: loser.body,
        reservedAfterRace,
      },
    );
    const raceQuota = await call('GET', '/storage/quota', { token: ownerToken });
    check(
      'quota summary after race shows exact reservation and remaining availability',
      raceQuota.status === 200 &&
        raceQuota.body?.reservedBytes === raceSize &&
        raceQuota.body?.usedBytes === usedBeforeRace &&
        raceQuota.body?.availableBytes === 2 * 1024 * 1024,
      raceQuota.body,
    );
    const raceAbort = await call('DELETE', `/uploads/${winner.body.session.id}`, {
      token: teacherToken,
    });
    check('aborting the race winner releases the reservation', raceAbort.status === 204);
    await adminDb.pool.query(
      `update institutions set storage_quota_bytes = '5368709120' where id = $1`,
      [instA],
    );
    const reservedRestored = await adminScalar<number>(
      'select storage_reserved_bytes::int as r from institutions where id = $1',
      [instA],
    );
    check('quota reservation returns to zero after releasing the winner', Number(reservedRestored) === 0);

    // --- 7. Storage driver contract (local + MinIO) and RLS -------------------
    console.log('\nStorage driver contract & RLS:');

    const localContract = await runStorageContract(
      new LocalDiskDriver(path.join(isolatedRoot, 'contract-local')),
      `verify-local-${suffix}`,
    );
    check(
      'LocalDiskDriver passes the shared storage contract',
      localContract.length >= 6 && localContract.every((item) => item.passed),
      localContract.filter((item) => !item.passed),
    );

    const s3Config = {
      endpoint: process.env.S3_ENDPOINT ?? 'http://localhost:9000',
      region: process.env.S3_REGION ?? 'us-east-1',
      accessKey: process.env.S3_ACCESS_KEY ?? 'learnloop',
      secretKey: process.env.S3_SECRET_KEY ?? 'learnloop-secret',
      bucket: process.env.S3_BUCKET ?? 'learnloop',
      forcePathStyle: (process.env.S3_FORCE_PATH_STYLE ?? 'true') !== 'false',
    };
    if (await endpointReachable(s3Config.endpoint)) {
      const s3Contract = await runStorageContract(
        new S3Driver(s3Config),
        `verify-s3-${suffix}`,
      );
      check(
        'S3Driver passes the shared storage contract against MinIO',
        s3Contract.length >= 6 && s3Contract.every((item) => item.passed),
        s3Contract.filter((item) => !item.passed),
      );
    } else {
      skip(`S3Driver contract (MinIO not reachable at ${s3Config.endpoint})`);
    }

    const tenantTables = [
      'storage_blobs',
      'upload_sessions',
      'uploads',
      'lesson_materials',
    ];
    const noContextCounts: Record<string, number> = {};
    for (const table of tenantTables) {
      const result = await runtimeDb.pool.query<{ n: number }>(
        `select count(*)::int as n from ${table}`,
      );
      noContextCounts[table] = result.rows[0]?.n ?? -1;
    }
    check(
      'Phase 2 tables return zero rows without app.institution_id (RLS fail-closed)',
      Object.values(noContextCounts).every((count) => count === 0),
      noContextCounts,
    );
    const wrongContextCounts: Record<string, number> = {};
    for (const table of tenantTables) {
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
      'Phase 2 tables return zero rows for an unrelated institution context',
      Object.values(wrongContextCounts).every((count) => count === 0),
      wrongContextCounts,
    );

    // Cross-tenant listing over API: owner B sees no upload sessions/materials of A.
    const ownerBCourses = await call('GET', '/sections', { token: ownerBToken });
    check(
      'owner B lists zero sections from institution A',
      ownerBCourses.status === 200 && ownerBCourses.body?.sections?.length === 0,
      ownerBCourses.body,
    );
  } finally {
    try {
      await clearRateLimits();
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
          `delete from users
            where id = any($1::uuid[]) or email = any($2::text[])`,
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

  console.log(`\nPhase 2 verification passed (${passed} checks, ${skipped} skipped).`);
}

main().catch((error: unknown) => {
  console.error('\nPhase 2 verification failed:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});

import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { adminDatabaseUrl, databaseUrl } from './config.js';

/**
 * Integration check for the Row-Level Security baseline (Phase 1, Step 1).
 *
 * Creates two throw-away institutions with data as the admin/owner role, then
 * connects as `learnloop_app` (DATABASE_URL) and asserts that:
 *   1. without app.institution_id nothing is visible
 *   2. with app.institution_id = A only A's rows are visible (and vice versa for B)
 *   3. cross-tenant INSERTs are rejected by the WITH CHECK clause
 *   4. role_permissions / users / permissions / otp_codes policies behave as designed
 *
 * Usage: pnpm db:verify-rls   (requires the Compose Postgres to be running)
 */

interface Ctx {
  institutionId?: string;
  userId?: string;
}

const admin = new Client({ connectionString: adminDatabaseUrl() });
const app = new Client({ connectionString: databaseUrl() });

let passed = 0;

function check(name: string, condition: boolean, detail?: unknown): void {
  if (!condition) {
    throw new Error(`FAILED: ${name}${detail === undefined ? '' : ` -> ${JSON.stringify(detail)}`}`);
  }
  passed += 1;
  console.log(`  ok  ${name}`);
}

/** Runs `fn` as the app role inside one transaction with the given GUC context. */
async function asApp<T>(ctx: Ctx, fn: (client: Client) => Promise<T>): Promise<T> {
  await app.query('BEGIN');
  try {
    await app.query(
      "select set_config('app.institution_id', $1, true), set_config('app.user_id', $2, true)",
      [ctx.institutionId ?? '', ctx.userId ?? ''],
    );
    const result = await fn(app);
    await app.query('COMMIT');
    return result;
  } catch (error) {
    await app.query('ROLLBACK');
    throw error;
  }
}

async function expectRlsViolation(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

async function main(): Promise<void> {
  await admin.connect();
  await app.connect();

  const suffix = randomUUID().slice(0, 8);
  const instA = randomUUID();
  const instB = randomUUID();
  const userA = randomUUID();
  const userB = randomUUID();
  const roleA = randomUUID();
  const roleB = randomUUID();
  const courseA = randomUUID();
  const courseB = randomUUID();
  const academicA = randomUUID();
  const academicB = randomUUID();
  const sectionA = randomUUID();
  const sectionB = randomUUID();
  const blobA = randomUUID();
  const blobB = randomUUID();
  const uploadSessionA = randomUUID();
  const uploadSessionB = randomUUID();
  const uploadA = randomUUID();
  const uploadB = randomUUID();
  const materialA = randomUUID();
  const materialB = randomUUID();
  const mediaAssetA = randomUUID();
  const mediaAssetB = randomUUID();
  const lessonA = randomUUID();
  const lessonB = randomUUID();

  try {
    // --- Arrange (admin/owner bypasses RLS) ---------------------------------
    await admin.query(
      `insert into institutions (id, name, slug) values ($1, $2, $3), ($4, $5, $6)`,
      [instA, `RLS Test A ${suffix}`, `rls-a-${suffix}`, instB, `RLS Test B ${suffix}`, `rls-b-${suffix}`],
    );
    await admin.query(
      `insert into users (id, full_name, email) values ($1, 'Student A', $2), ($3, 'Student B', $4)`,
      [userA, `a-${suffix}@rls.test`, userB, `b-${suffix}@rls.test`],
    );
    await admin.query(
      `insert into roles (id, institution_id, key, name, is_system) values
         ($1, $2, 'student', 'Student', true), ($3, $4, 'student', 'Student', true)`,
      [roleA, instA, roleB, instB],
    );
    await admin.query(
      `insert into role_permissions (role_id, permission_key, scope) values ($1, 'audit:read', 'own')`,
      [roleA],
    );
    await admin.query(
      `insert into memberships (institution_id, user_id, role_id) values ($1, $2, $3), ($4, $5, $6)`,
      [instA, userA, roleA, instB, userB, roleB],
    );
    await admin.query(
      `insert into courses (id, institution_id, code, title) values ($1, $2, 'C1', 'Course A'), ($3, $4, 'C1', 'Course B')`,
      [courseA, instA, courseB, instB],
    );
    await admin.query(
      `insert into student_link_codes (institution_id, student_user_id, code_hash, expires_at)
       values ($1, $2, $3, now() + interval '1 day'), ($4, $5, $6, now() + interval '1 day')`,
      [instA, userA, `link-hash-a-${suffix}`, instB, userB, `link-hash-b-${suffix}`],
    );
    await admin.query(
      `insert into academic_sessions (id, institution_id, name, starts_on, ends_on)
       values ($1, $2, 'RLS Session A', '2026-01-01', '2026-12-31'),
              ($3, $4, 'RLS Session B', '2026-01-01', '2026-12-31')`,
      [academicA, instA, academicB, instB],
    );
    await admin.query(
      `insert into sections (id, institution_id, course_id, academic_session_id, name)
       values ($1, $2, $3, $4, 'RLS A'), ($5, $6, $7, $8, 'RLS B')`,
      [sectionA, instA, courseA, academicA, sectionB, instB, courseB, academicB],
    );
    await admin.query(
      `insert into storage_blobs (id, institution_id, sha256, size_bytes, storage_key)
       values ($1, $2, $3, 10, $4), ($5, $6, $7, 20, $8)`,
      [
        blobA,
        instA,
        `a-${suffix}`.padEnd(64, '0'),
        `blobs/a/${suffix}`,
        blobB,
        instB,
        `b-${suffix}`.padEnd(64, '0'),
        `blobs/b/${suffix}`,
      ],
    );
    await admin.query(
      `insert into upload_sessions
         (id, institution_id, section_id, created_by_user_id, context, original_filename,
          size_bytes, chunk_size_bytes, total_chunks, received_chunks, expires_at)
       values ($1, $2, $3, $4, 'lesson', 'a.pdf', 10, 8, 2, '{0}', now() + interval '1 day'),
              ($5, $6, $7, $8, 'lesson', 'b.pdf', 20, 8, 3, '{0}', now() + interval '1 day')`,
      [uploadSessionA, instA, sectionA, userA, uploadSessionB, instB, sectionB, userB],
    );
    await admin.query(
      `insert into uploads
         (id, institution_id, upload_session_id, section_id, created_by_user_id, context,
          original_filename, size_bytes, sha256, status, storage_key)
       values ($1, $2, $3, $4, $5, 'lesson', 'a.pdf', 10, $6, 'quarantined', $7),
              ($8, $9, $10, $11, $12, 'lesson', 'b.pdf', 20, $13, 'quarantined', $14)`,
      [
        uploadA,
        instA,
        uploadSessionA,
        sectionA,
        userA,
        `a-${suffix}`.padEnd(64, '0'),
        `quarantine/${instA}/${uploadSessionA}`,
        uploadB,
        instB,
        uploadSessionB,
        sectionB,
        userB,
        `b-${suffix}`.padEnd(64, '0'),
        `quarantine/${instB}/${uploadSessionB}`,
      ],
    );
    await admin.query(
      `insert into lesson_materials
         (id, institution_id, section_id, upload_id, blob_id, title, original_filename,
          size_bytes, sha256, status, uploaded_by_user_id)
       values ($1, $2, $3, $4, $5, 'Material A', 'a.pdf', 10, $6, 'clean', $7),
              ($8, $9, $10, $11, $12, 'Material B', 'b.pdf', 20, $13, 'clean', $14)`,
      [
        materialA,
        instA,
        sectionA,
        uploadA,
        blobA,
        `a-${suffix}`.padEnd(64, '0'),
        userA,
        materialB,
        instB,
        sectionB,
        uploadB,
        blobB,
        `b-${suffix}`.padEnd(64, '0'),
        userB,
      ],
    );
    await admin.query(
      `insert into media_assets
         (id, institution_id, upload_id, blob_id, sha256, size_bytes, original_filename, status)
       values ($1, $2, $3, $4, $5, 10, 'a.mp4', 'ready'),
              ($6, $7, $8, $9, $10, 20, 'b.mp4', 'ready')`,
      [
        mediaAssetA,
        instA,
        uploadA,
        blobA,
        `a-${suffix}`.padEnd(64, '0'),
        mediaAssetB,
        instB,
        uploadB,
        blobB,
        `b-${suffix}`.padEnd(64, '0'),
      ],
    );
    await admin.query(
      `insert into lessons
         (id, institution_id, section_id, asset_id, upload_session_id, upload_id, blob_id,
          created_by_user_id, title)
       values ($1, $2, $3, $4, $5, $6, $7, $8, 'Lesson A'),
              ($9, $10, $11, $12, $13, $14, $15, $16, 'Lesson B')`,
      [
        lessonA,
        instA,
        sectionA,
        mediaAssetA,
        uploadSessionA,
        uploadA,
        blobA,
        userA,
        lessonB,
        instB,
        sectionB,
        mediaAssetB,
        uploadSessionB,
        uploadB,
        blobB,
        userB,
      ],
    );
    await admin.query(
      `insert into media_renditions
         (institution_id, lesson_id, name, width, height, bandwidth)
       values ($1, $2, '360p', 640, 360, 800000), ($3, $4, '360p', 640, 360, 800000)`,
      [instA, lessonA, instB, lessonB],
    );
    await admin.query(
      `insert into transcode_chunks
         (institution_id, lesson_id, rendition, chunk_index, start_ms, end_ms)
       values ($1, $2, '360p', 0, 0, 120000), ($3, $4, '360p', 0, 0, 120000)`,
      [instA, lessonA, instB, lessonB],
    );
    await admin.query(
      `insert into transcripts (institution_id, lesson_id, language, status)
       values ($1, $2, 'en', 'pending'), ($3, $4, 'en', 'pending')`,
      [instA, lessonA, instB, lessonB],
    );

    console.log('\nRLS verification as learnloop_app:');

    // --- 1. No context -> fail closed ----------------------------------------
    const none = await asApp({}, (c) => c.query('select id from institutions'));
    check('no context: institutions returns 0 rows', none.rowCount === 0, none.rows);
    const noneCourses = await asApp({}, (c) => c.query('select id from courses'));
    check('no context: courses returns 0 rows', noneCourses.rowCount === 0, noneCourses.rows);
    const noneUsers = await asApp({}, (c) => c.query('select id from users'));
    check('no context: users returns 0 rows', noneUsers.rowCount === 0, noneUsers.rows);
    const noneLinkCodes = await asApp({}, (c) => c.query('select id from student_link_codes'));
    check('no context: student_link_codes returns 0 rows', noneLinkCodes.rowCount === 0, noneLinkCodes.rows);
    for (const table of [
      'storage_blobs',
      'upload_sessions',
      'uploads',
      'lesson_materials',
      'media_assets',
      'lessons',
      'media_renditions',
      'transcode_chunks',
      'transcripts',
    ]) {
      const nonePhase2 = await asApp({}, (c) => c.query(`select id from ${table}`));
      check(`no context: ${table} returns 0 rows`, nonePhase2.rowCount === 0, nonePhase2.rows);
    }

    // --- 2. Tenant A sees only A ----------------------------------------------
    await asApp({ institutionId: instA }, async (c) => {
      const institutions = await c.query('select id from institutions');
      check('context A: institutions sees only A', institutions.rows.length === 1 && institutions.rows[0].id === instA, institutions.rows);
      const courses = await c.query('select id from courses');
      check('context A: courses sees only A', courses.rows.length === 1 && courses.rows[0].id === courseA, courses.rows);
      const roles = await c.query('select id from roles');
      check('context A: roles sees only A', roles.rows.length === 1 && roles.rows[0].id === roleA, roles.rows);
      const grants = await c.query('select permission_key from role_permissions');
      check('context A: role_permissions sees only A role grants', grants.rows.length === 1 && grants.rows[0].permission_key === 'audit:read', grants.rows);
      const members = await c.query('select user_id from memberships');
      check('context A: memberships sees only A', members.rows.length === 1 && members.rows[0].user_id === userA, members.rows);
      const users = await c.query('select id from users');
      check('context A: users sees only A member', users.rows.length === 1 && users.rows[0].id === userA, users.rows);
      const linkCodes = await c.query('select institution_id, code_hash from student_link_codes');
      check('context A: student_link_codes sees only A', linkCodes.rows.length === 1 && linkCodes.rows[0].institution_id === instA, linkCodes.rows);
      for (const table of [
        'storage_blobs',
        'upload_sessions',
        'uploads',
        'lesson_materials',
        'media_assets',
        'lessons',
        'media_renditions',
        'transcode_chunks',
        'transcripts',
      ]) {
        const rows = await c.query(`select institution_id from ${table}`);
        check(
          `context A: ${table} sees only A`,
          rows.rows.length === 1 && rows.rows[0].institution_id === instA,
          rows.rows,
        );
      }
    });

    // --- 3. Tenant B sees only B ----------------------------------------------
    await asApp({ institutionId: instB }, async (c) => {
      const courses = await c.query('select id from courses');
      check('context B: courses sees only B', courses.rows.length === 1 && courses.rows[0].id === courseB, courses.rows);
      const grants = await c.query('select permission_key from role_permissions');
      check('context B: role_permissions sees only B grants (none)', grants.rows.length === 0, grants.rows);
      const users = await c.query('select id from users');
      check('context B: users sees only B member', users.rows.length === 1 && users.rows[0].id === userB, users.rows);
      const linkCodes = await c.query('select institution_id from student_link_codes');
      check('context B: student_link_codes sees only B', linkCodes.rows.length === 1 && linkCodes.rows[0].institution_id === instB, linkCodes.rows);
      for (const table of [
        'storage_blobs',
        'upload_sessions',
        'uploads',
        'lesson_materials',
        'media_assets',
        'lessons',
        'media_renditions',
        'transcode_chunks',
        'transcripts',
      ]) {
        const rows = await c.query(`select institution_id from ${table}`);
        check(
          `context B: ${table} sees only B`,
          rows.rows.length === 1 && rows.rows[0].institution_id === instB,
          rows.rows,
        );
      }
    });

    // --- 4. Cross-tenant writes are rejected ------------------------------------
    const insertCode = await expectRlsViolation(
      asApp({ institutionId: instA }, (c) =>
        c.query(`insert into courses (institution_id, code, title) values ($1, 'X1', 'Sneaky')`, [instB]),
      ),
    );
    check('context A: INSERT course into B is rejected by RLS', insertCode === '42501', insertCode);

    const insertLinkCode = await expectRlsViolation(
      asApp({ institutionId: instA }, (c) =>
        c.query(
          `insert into student_link_codes (institution_id, student_user_id, code_hash, expires_at)
           values ($1, $2, $3, now() + interval '1 day')`,
          [instB, userB, `link-hash-x-${suffix}`],
        ),
      ),
    );
    check('context A: INSERT student link code into B is rejected by RLS', insertLinkCode === '42501', insertLinkCode);

    const updateResult = await asApp({ institutionId: instA }, (c) =>
      c.query(`update courses set title = 'Hacked' where id = $1`, [courseB]),
    );
    check('context A: UPDATE of B course affects 0 rows', updateResult.rowCount === 0, updateResult.rowCount);

    const insertBlob = await expectRlsViolation(
      asApp({ institutionId: instA }, (c) =>
        c.query(
          `insert into storage_blobs (institution_id, sha256, size_bytes, storage_key)
           values ($1, $2, 5, $3)`,
          [instB, `x-${suffix}`.padEnd(64, '0'), `blobs/x/${suffix}`],
        ),
      ),
    );
    check('context A: INSERT storage blob into B is rejected by RLS', insertBlob === '42501', insertBlob);

    // --- 5. Self-visibility without an institution context -----------------------
    const self = await asApp({ userId: userA }, (c) => c.query('select id from users'));
    check('user context without institution: sees only self', self.rows.length === 1 && self.rows[0].id === userA, self.rows);

    // --- 6. Global catalogue & pre-auth tables ------------------------------------
    const perms = await asApp({}, (c) => c.query('select count(*)::int as n from permissions'));
    check('permissions: readable catalogue (>= 16 rows)', perms.rows[0].n >= 16, perms.rows);
    const permUpdate = await asApp({}, (c) => c.query(`update permissions set description = 'x' where key = 'audit:read'`));
    check('permissions: app role cannot UPDATE catalogue', permUpdate.rowCount === 0, permUpdate.rowCount);

    const otpInsert = await expectRlsViolation(
      asApp({}, (c) =>
        c.query(`insert into otp_codes (phone, code_hash, expires_at) values ('+8801700000000', 'x', now() + interval '5 minutes')`),
      ),
    );
    check('otp_codes: direct INSERT by app role is rejected by RLS', otpInsert === '42501', otpInsert);
  } finally {
    // --- Cleanup (admin) ----------------------------------------------------------
    await admin.query('delete from lesson_materials where institution_id = any($1::uuid[])', [
      [instA, instB],
    ]);
    await admin.query('delete from uploads where institution_id = any($1::uuid[])', [
      [instA, instB],
    ]);
    await admin.query('delete from upload_sessions where institution_id = any($1::uuid[])', [
      [instA, instB],
    ]);
    await admin.query('delete from storage_blobs where institution_id = any($1::uuid[])', [
      [instA, instB],
    ]);
    await admin.query('delete from institutions where id = any($1::uuid[])', [[instA, instB]]);
    await admin.query('delete from users where id = any($1::uuid[])', [[userA, userB]]);
    await admin.end();
    await app.end();
  }

  console.log(`\nRLS verification passed (${passed} checks).`);
}

main().catch((error: unknown) => {
  console.error('\nRLS verification failed:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});

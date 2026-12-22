import { randomInt, randomUUID } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  academicSessions,
  courses,
  enrollments,
  guardianInvites,
  guardianLinks,
  memberships,
  roles,
  sections,
  users,
} from '@learnloop/db';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { CryptoService } from '../auth/crypto.service';
import type { Env } from '../config/env';
import { pgErrorInfo } from '../common/pg-errors';
import { DatabaseService } from '../database/database.service';
import { RedisService } from '../redis/redis.service';
import {
  ONBOARDING_FILE_PREFIX,
  ONBOARDING_INVITE_TTL_DAYS,
  ONBOARDING_REPORT_PREFIX,
  ONBOARDING_REPORT_TTL_SECONDS,
  type OnboardingDevInvite,
  type OnboardingJobData,
  type OnboardingProgress,
  type OnboardingResult,
  type OnboardingRowError,
} from './onboarding.constants';
import {
  csvEscape,
  parseOnboardingFile,
  validateOnboardingRow,
  type ValidatedOnboardingRow,
} from './onboarding.parser';

interface Foundation {
  studentRoleId: string;
  sections: Map<string, string>;
}

interface RowOutcome {
  studentId: string;
  studentCreated: boolean;
  enrollmentCreated: boolean;
  enrollmentUpdated: boolean;
  inviteCreated: boolean;
  inviteExisting: boolean;
  devInvite?: OnboardingDevInvite;
}

function buildErrorReportCsv(errors: OnboardingRowError[]): string {
  const lines = ['row,name,roll,section,guardian_phone,error'];
  for (const error of [...errors].sort((a, b) => a.row - b.row)) {
    lines.push(
      [
        String(error.row),
        error.name ?? '',
        error.roll ?? '',
        error.section ?? '',
        error.guardianPhone ?? '',
        error.message,
      ]
        .map((value) => csvEscape(value))
        .join(','),
    );
  }
  return `${lines.join('\r\n')}\r\n`;
}

function friendlyRowError(error: unknown): string {
  const { code, constraint } = pgErrorInfo(error);
  if (code === '23505') {
    if (constraint?.includes('enrollments')) {
      return 'Roll number or section enrollment conflicts with existing data';
    }
    return 'Row conflicts with existing data';
  }
  if (code === '23503') return 'Row references a record that does not exist';
  if (code?.startsWith('22')) return 'Row contains invalid data';
  return 'Could not save this row';
}

/**
 * Executes one bulk onboarding job (FR-1.5) as the RLS-bound app role:
 * creates student accounts, student memberships, section enrollments (keyed by
 * roll number, so re-uploads are idempotent) and guardian invites, and writes a
 * per-row CSV error report to Redis for download.
 */
@Injectable()
export class OnboardingProcessorService {
  private readonly logger = new Logger(OnboardingProcessorService.name);
  private readonly devCodes: boolean;

  constructor(
    private readonly db: DatabaseService,
    private readonly crypto: CryptoService,
    private readonly redis: RedisService,
    config: ConfigService<Env, true>,
  ) {
    this.devCodes = config.get('NODE_ENV', { infer: true }) !== 'production';
  }

  async process(
    data: OnboardingJobData,
    reportProgress?: (progress: OnboardingProgress) => Promise<void>,
  ): Promise<OnboardingResult> {
    const client = await this.redis.getReadyClient();
    const fileKey = `${ONBOARDING_FILE_PREFIX}${data.jobId}`;

    try {
      const stored = await client.get(fileKey);
      if (!stored) {
        throw new Error('Onboarding upload was not found or has expired');
      }
      let filename = data.filename;
      let buffer = Buffer.alloc(0);
      try {
        const payload = JSON.parse(stored) as { filename?: string; contentBase64?: string };
        filename = payload.filename ?? filename;
        buffer = Buffer.from(payload.contentBase64 ?? '', 'base64');
      } catch {
        throw new Error('Onboarding upload payload is corrupted');
      }

      const parsed = await parseOnboardingFile(filename, buffer);
      if (parsed.fileErrors.length > 0) {
        return await this.finish(data.jobId, data.institutionId, {
          totalRows: 0,
          validRows: 0,
          studentsCreated: 0,
          studentsMatched: 0,
          enrollmentsCreated: 0,
          enrollmentsUpdated: 0,
          invitesCreated: 0,
          invitesExisting: 0,
          errors: parsed.fileErrors.map((message) => ({ row: 1, message })),
          devInvites: [],
        });
      }

      const validSections = [
        ...new Set(
          parsed.rows
            .map((row) => validateOnboardingRow(row).row?.section)
            .filter((value): value is string => Boolean(value)),
        ),
      ];
      const foundation = await this.ensureFoundation(
        data.institutionId,
        data.userId,
        validSections,
      );

      const totalRows = parsed.rows.length;
      const errors: OnboardingRowError[] = [];
      const devInvites: OnboardingDevInvite[] = [];
      const seenRolls = new Map<string, number>();
      let processed = 0;
      let validRows = 0;
      let studentsCreated = 0;
      let studentsMatched = 0;
      let enrollmentsCreated = 0;
      let enrollmentsUpdated = 0;
      let invitesCreated = 0;
      let invitesExisting = 0;

      for (const raw of parsed.rows) {
        const validation = validateOnboardingRow(raw);
        if (!validation.row) {
          errors.push({
            row: raw.row,
            name: raw.name || undefined,
            roll: raw.roll || undefined,
            section: raw.section || undefined,
            guardianPhone: raw.guardianPhone || undefined,
            message: validation.error ?? 'Invalid row',
          });
          processed += 1;
          continue;
        }
        const row = validation.row;
        const firstRow = seenRolls.get(row.roll);
        if (firstRow !== undefined) {
          errors.push({
            row: row.row,
            name: row.name,
            roll: row.roll,
            section: row.section,
            guardianPhone: row.guardianPhone ?? undefined,
            message: `Duplicate roll "${row.roll}" (also appears on row ${firstRow})`,
          });
          processed += 1;
          continue;
        }
        seenRolls.set(row.roll, row.row);

        const sectionId = foundation.sections.get(row.section);
        if (!sectionId) {
          errors.push({
            row: row.row,
            name: row.name,
            roll: row.roll,
            section: row.section,
            guardianPhone: row.guardianPhone ?? undefined,
            message: 'Section could not be prepared',
          });
          processed += 1;
          continue;
        }

        try {
          const outcome = await this.processRow(
            data,
            foundation.studentRoleId,
            sectionId,
            row,
          );
          validRows += 1;
          if (outcome.studentCreated) studentsCreated += 1;
          else studentsMatched += 1;
          if (outcome.enrollmentCreated) enrollmentsCreated += 1;
          if (outcome.enrollmentUpdated) enrollmentsUpdated += 1;
          if (outcome.inviteCreated) invitesCreated += 1;
          if (outcome.inviteExisting) invitesExisting += 1;
          if (outcome.devInvite) devInvites.push(outcome.devInvite);
        } catch (error) {
          this.logger.warn(
            `Onboarding job ${data.jobId} row ${row.row} failed: ${error instanceof Error ? error.message : String(error)}`,
          );
          errors.push({
            row: row.row,
            name: row.name,
            roll: row.roll,
            section: row.section,
            guardianPhone: row.guardianPhone ?? undefined,
            message: friendlyRowError(error),
          });
        }

        processed += 1;
        if (reportProgress && (processed % 10 === 0 || processed === totalRows)) {
          try {
            await reportProgress({ processed, total: totalRows });
          } catch {
            // Progress reporting must never fail the job.
          }
        }
      }

      if (reportProgress) {
        try {
          await reportProgress({ processed: totalRows, total: totalRows });
        } catch {
          // Progress reporting must never fail the job.
        }
      }

      return await this.finish(data.jobId, data.institutionId, {
        totalRows,
        validRows,
        studentsCreated,
        studentsMatched,
        enrollmentsCreated,
        enrollmentsUpdated,
        invitesCreated,
        invitesExisting,
        errors,
        devInvites,
      });
    } finally {
      try {
        await client.del(fileKey);
      } catch {
        // Best-effort cleanup; the key also has a TTL.
      }
    }
  }

  private async finish(
    jobId: string,
    institutionId: string,
    summary: Omit<
      OnboardingResult,
      'jobId' | 'institutionId' | 'errorRows' | 'devInvites'
    > & { devInvites: OnboardingDevInvite[] },
  ): Promise<OnboardingResult> {
    const client = await this.redis.getReadyClient();
    const csv = buildErrorReportCsv(summary.errors);
    await client.set(
      `${ONBOARDING_REPORT_PREFIX}${jobId}`,
      csv,
      'EX',
      ONBOARDING_REPORT_TTL_SECONDS,
    );
    return {
      jobId,
      institutionId,
      totalRows: summary.totalRows,
      validRows: summary.validRows,
      errorRows: summary.errors.length,
      studentsCreated: summary.studentsCreated,
      studentsMatched: summary.studentsMatched,
      enrollmentsCreated: summary.enrollmentsCreated,
      enrollmentsUpdated: summary.enrollmentsUpdated,
      invitesCreated: summary.invitesCreated,
      invitesExisting: summary.invitesExisting,
      errors: summary.errors,
      ...(this.devCodes ? { devInvites: summary.devInvites } : {}),
    };
  }

  /**
   * Ensures the institution has an active academic session, a default course
   * (`GENERAL`) and a section row for every section named in the upload (minimal
   * scaffolding until full course/section CRUD arrives in Phase 2).
   */
  private async ensureFoundation(
    institutionId: string,
    userId: string,
    sectionNames: string[],
  ): Promise<Foundation> {
    return this.db.withContext(institutionId, userId, async (tx) => {
      const roleRows = await tx
        .select({ id: roles.id, key: roles.key })
        .from(roles)
        .where(eq(roles.institutionId, institutionId));
      const studentRole = roleRows.find((role) => role.key === 'student');
      if (!studentRole) {
        throw new Error('Institution is missing the seeded student role');
      }

      let sessionRows = await tx
        .select({ id: academicSessions.id })
        .from(academicSessions)
        .where(
          and(eq(academicSessions.institutionId, institutionId), eq(academicSessions.isActive, true)),
        )
        .limit(1);
      if (!sessionRows[0]) {
        const year = new Date().getFullYear();
        const name = `Academic Session ${year}`;
        await tx
          .insert(academicSessions)
          .values({
            institutionId,
            name,
            startsOn: `${year}-01-01`,
            endsOn: `${year}-12-31`,
            isActive: true,
          })
          .onConflictDoNothing();
        sessionRows = await tx
          .select({ id: academicSessions.id })
          .from(academicSessions)
          .where(
            and(
              eq(academicSessions.institutionId, institutionId),
              eq(academicSessions.name, name),
            ),
          )
          .limit(1);
      }
      const sessionId = sessionRows[0]?.id;
      if (!sessionId) throw new Error('Could not prepare an academic session');

      let courseRows = await tx
        .select({ id: courses.id })
        .from(courses)
        .where(and(eq(courses.institutionId, institutionId), eq(courses.code, 'GENERAL')))
        .limit(1);
      if (!courseRows[0]) {
        await tx
          .insert(courses)
          .values({
            institutionId,
            code: 'GENERAL',
            title: 'General',
            description: 'Default course created by bulk onboarding',
          })
          .onConflictDoNothing();
        courseRows = await tx
          .select({ id: courses.id })
          .from(courses)
          .where(and(eq(courses.institutionId, institutionId), eq(courses.code, 'GENERAL')))
          .limit(1);
      }
      const courseId = courseRows[0]?.id;
      if (!courseId) throw new Error('Could not prepare the default course');

      const sectionMap = new Map<string, string>();
      for (const sectionName of sectionNames) {
        let sectionRows = await tx
          .select({ id: sections.id })
          .from(sections)
          .where(
            and(
              eq(sections.institutionId, institutionId),
              eq(sections.academicSessionId, sessionId),
              eq(sections.courseId, courseId),
              eq(sections.name, sectionName),
            ),
          )
          .limit(1);
        if (!sectionRows[0]) {
          await tx
            .insert(sections)
            .values({
              institutionId,
              courseId,
              academicSessionId: sessionId,
              name: sectionName,
            })
            .onConflictDoNothing();
          sectionRows = await tx
            .select({ id: sections.id })
            .from(sections)
            .where(
              and(
                eq(sections.institutionId, institutionId),
                eq(sections.academicSessionId, sessionId),
                eq(sections.courseId, courseId),
                eq(sections.name, sectionName),
              ),
            )
            .limit(1);
        }
        if (!sectionRows[0]) throw new Error('Could not prepare a section');
        sectionMap.set(sectionName, sectionRows[0].id);
      }
      return { studentRoleId: studentRole.id, sections: sectionMap };
    });
  }

  private async processRow(
    data: OnboardingJobData,
    studentRoleId: string,
    sectionId: string,
    row: ValidatedOnboardingRow,
  ): Promise<RowOutcome> {
    return this.db.withContext(data.institutionId, data.userId, async (tx) => {
      const existingRows = await tx
        .select({
          id: enrollments.id,
          studentUserId: enrollments.studentUserId,
          sectionId: enrollments.sectionId,
          status: enrollments.status,
        })
        .from(enrollments)
        .where(
          and(
            eq(enrollments.institutionId, data.institutionId),
            eq(enrollments.rollNumber, row.roll),
          ),
        )
        .limit(1);
      const existing = existingRows[0];

      let studentId: string;
      let studentCreated = false;
      let enrollmentCreated = false;
      let enrollmentUpdated = false;

      if (existing) {
        studentId = existing.studentUserId;
        if (existing.sectionId !== sectionId || existing.status !== 'active') {
          await tx
            .update(enrollments)
            .set({ sectionId, status: 'active' })
            .where(eq(enrollments.id, existing.id));
          enrollmentUpdated = true;
        }
      } else {
        studentId = randomUUID();
        // Transaction-local GUC switch so the users_insert_self RLS policy
        // (`id = current_user_id()`) admits the new account in this same tx.
        await tx.execute(sql`select set_config('app.user_id', ${studentId}, true)`);
        await tx.insert(users).values({ id: studentId, fullName: row.name });
        await tx.insert(memberships).values({
          institutionId: data.institutionId,
          userId: studentId,
          roleId: studentRoleId,
          status: 'active',
        });
        // Restore the staff actor as app.user_id for the rest of this transaction.
        await tx.execute(sql`select set_config('app.user_id', ${data.userId}, true)`);
        await tx.insert(enrollments).values({
          institutionId: data.institutionId,
          sectionId,
          studentUserId: studentId,
          rollNumber: row.roll,
          status: 'active',
        });
        studentCreated = true;
        enrollmentCreated = true;
      }

      let inviteCreated = false;
      let inviteExisting = false;
      let devInvite: OnboardingDevInvite | undefined;

      if (row.guardianPhone) {
        const guardianPhone = row.guardianPhone;
        const linked = await tx
          .select({ id: guardianLinks.id })
          .from(guardianLinks)
          .innerJoin(users, eq(users.id, guardianLinks.guardianUserId))
          .where(
            and(
              eq(guardianLinks.institutionId, data.institutionId),
              eq(guardianLinks.studentUserId, studentId),
              eq(users.phone, guardianPhone),
              eq(guardianLinks.status, 'active'),
            ),
          )
          .limit(1);

        if (linked[0]) {
          inviteExisting = true;
        } else {
          const now = new Date();
          const pendingRows = await tx
            .select({ id: guardianInvites.id, expiresAt: guardianInvites.expiresAt })
            .from(guardianInvites)
            .where(
              and(
                eq(guardianInvites.institutionId, data.institutionId),
                eq(guardianInvites.studentUserId, studentId),
                eq(guardianInvites.guardianPhone, guardianPhone),
                isNull(guardianInvites.acceptedAt),
              ),
            )
            .limit(1);
          const pending = pendingRows[0];
          const pendingExpiresAt = pending ? new Date(pending.expiresAt).getTime() : 0;

          if (pending && pendingExpiresAt > now.getTime()) {
            inviteExisting = true;
          } else {
            const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
            const codeHash = this.crypto.hashOneTimeCode(guardianPhone, 'guardian_link', code);
            const expiresAt = new Date(
              now.getTime() + ONBOARDING_INVITE_TTL_DAYS * 86_400_000,
            );
            if (pending) {
              await tx
                .update(guardianInvites)
                .set({ codeHash, expiresAt })
                .where(eq(guardianInvites.id, pending.id));
            } else {
              await tx.insert(guardianInvites).values({
                institutionId: data.institutionId,
                studentUserId: studentId,
                guardianPhone,
                codeHash,
                expiresAt,
                createdByUserId: data.userId,
              });
            }
            inviteCreated = true;
            if (this.devCodes) {
              devInvite = { row: row.row, guardianPhone, code };
            }
          }
        }
      }

      return {
        studentId,
        studentCreated,
        enrollmentCreated,
        enrollmentUpdated,
        inviteCreated,
        inviteExisting,
        devInvite,
      };
    });
  }
}

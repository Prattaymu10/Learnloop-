import { Injectable, NotFoundException } from '@nestjs/common';
import { grades, users, visibleGradesWhere } from '@learnloop/db';
import { and, asc, desc, eq } from 'drizzle-orm';
import { DatabaseService } from '../database/database.service';
import { PermissionsService } from '../permissions/permissions.service';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Minimal Phase-1 report-card read model used by the Step 7 acceptance
 * contract (FR-1.8/1.9). Full report-card generation, PDF export and
 * term/assignment aggregation arrive with Phases 4, 5 and 8; this endpoint
 * already proves the production authorization path:
 *
 *  - the global permission guard requires `grade:view` (403 when absent);
 *  - `visibleGradesWhere(subject, now)` filters relationship scope, branch
 *    scope and publication time inside SQL under the tenant RLS transaction;
 *  - an invisible or unpublished target returns 404 `report_card_not_found`
 *    so students, parents and other roles cannot probe other students' ids.
 */
@Injectable()
export class GradesService {
  constructor(
    private readonly db: DatabaseService,
    private readonly permissions: PermissionsService,
  ) {}

  async getReportCard(userId: string, institutionId: string, studentUserId: string) {
    const subject = await this.permissions.getSubject(userId, institutionId);
    if (!subject || !UUID_PATTERN.test(studentUserId)) {
      throw reportCardNotFound();
    }

    const now = new Date();
    const rows = await this.db.withContext(institutionId, userId, (tx) =>
      tx
        .select({
          id: grades.id,
          sectionId: grades.sectionId,
          studentUserId: grades.studentUserId,
          title: grades.title,
          score: grades.score,
          maxScore: grades.maxScore,
          version: grades.version,
          publishedAt: grades.publishedAt,
          createdAt: grades.createdAt,
          updatedAt: grades.updatedAt,
        })
        .from(grades)
        .where(
          and(
            eq(grades.institutionId, institutionId),
            eq(grades.studentUserId, studentUserId),
            visibleGradesWhere(subject, now),
          ),
        )
        .orderBy(desc(grades.publishedAt), asc(grades.createdAt)),
    );

    if (rows.length === 0) {
      throw reportCardNotFound();
    }

    // Users are visible under RLS to members of the same institution; a
    // parent/student guessing an invisible id never reaches this query.
    const studentRows = await this.db.withContext(institutionId, userId, (tx) =>
      tx
        .select({ id: users.id, fullName: users.fullName })
        .from(users)
        .where(eq(users.id, studentUserId))
        .limit(1),
    );

    return {
      reportCardId: studentUserId,
      studentUserId,
      student: {
        id: studentUserId,
        fullName: studentRows[0]?.fullName ?? null,
      },
      generatedAt: now.toISOString(),
      grades: rows.map((row) => ({
        id: row.id,
        sectionId: row.sectionId,
        title: row.title,
        score: row.score,
        maxScore: row.maxScore,
        version: row.version,
        publishedAt: row.publishedAt,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      })),
    };
  }
}

function reportCardNotFound(): NotFoundException {
  return new NotFoundException({
    title: 'Not Found',
    detail: 'Report card not found.',
    code: 'report_card_not_found',
  });
}

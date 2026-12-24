import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { DatabaseTransaction } from '@learnloop/db';
import {
  academicSessions,
  branches,
  calendarDays,
  courses,
  enrollments,
  memberships,
  roles,
  sectionStaff,
  sections,
  users,
  visibleSectionsWhere,
} from '@learnloop/db';
import type { AccessSubject } from '@learnloop/shared';
import { and, asc, eq, gte, lte, or, sql } from 'drizzle-orm';
import { AuditService } from '../audit/audit.service';
import { isUniqueViolation, pgErrorInfo } from '../common/pg-errors';
import { DatabaseService } from '../database/database.service';
import type {
  AddEnrollmentInput,
  AddSectionStaffInput,
  CreateAcademicSessionInput,
  CreateCourseInput,
  CreateSectionInput,
  UpdateAcademicSessionInput,
  UpdateCourseInput,
  UpdateEnrollmentInput,
  UpdateSectionInput,
  UpsertCalendarDayInput,
} from './courses.schemas';

function isDateRangeValid(startsOn: string, endsOn: string): boolean {
  return startsOn <= endsOn;
}

@Injectable()
export class CoursesService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  // --- Academic sessions -----------------------------------------------------

  async listSessions(institutionId: string) {
    return this.db.withContext(institutionId, undefined, (tx) =>
      tx
        .select()
        .from(academicSessions)
        .where(eq(academicSessions.institutionId, institutionId))
        .orderBy(asc(academicSessions.startsOn)),
    );
  }

  async createSession(
    institutionId: string,
    actorUserId: string,
    input: CreateAcademicSessionInput,
  ) {
    if (!isDateRangeValid(input.startsOn, input.endsOn)) {
      throw new BadRequestException('startsOn must be on or before endsOn');
    }
    try {
      return await this.db.withContext(institutionId, actorUserId, async (tx) => {
        if (input.isActive) {
          await tx
            .update(academicSessions)
            .set({ isActive: false, updatedAt: new Date() })
            .where(eq(academicSessions.institutionId, institutionId));
        }
        const [row] = await tx
          .insert(academicSessions)
          .values({
            institutionId,
            name: input.name,
            startsOn: input.startsOn,
            endsOn: input.endsOn,
            isActive: input.isActive ?? false,
          })
          .returning();
        await this.audit.record(
          {
            institutionId,
            actorUserId,
            action: 'academic_session.create',
            entityType: 'academic_session',
            entityId: row.id,
          },
          tx,
        );
        return row;
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException('An academic session with this name already exists');
      }
      throw error;
    }
  }

  async updateSession(
    institutionId: string,
    actorUserId: string,
    sessionId: string,
    input: UpdateAcademicSessionInput,
  ) {
    return this.db.withContext(institutionId, actorUserId, async (tx) => {
      const existing = await tx
        .select()
        .from(academicSessions)
        .where(eq(academicSessions.id, sessionId))
        .limit(1);
      const current = existing[0];
      if (!current) throw new NotFoundException('Academic session not found');
      const startsOn = input.startsOn ?? current.startsOn;
      const endsOn = input.endsOn ?? current.endsOn;
      if (!isDateRangeValid(startsOn, endsOn)) {
        throw new BadRequestException('startsOn must be on or before endsOn');
      }
      if (input.isActive) {
        await tx
          .update(academicSessions)
          .set({ isActive: false, updatedAt: new Date() })
          .where(
            and(
              eq(academicSessions.institutionId, institutionId),
              sql`${academicSessions.id} <> ${sessionId}`,
            ),
          );
      }
      const [row] = await tx
        .update(academicSessions)
        .set({
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.startsOn !== undefined ? { startsOn: input.startsOn } : {}),
          ...(input.endsOn !== undefined ? { endsOn: input.endsOn } : {}),
          ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
          updatedAt: new Date(),
        })
        .where(eq(academicSessions.id, sessionId))
        .returning();
      await this.audit.record(
        {
          institutionId,
          actorUserId,
          action: 'academic_session.update',
          entityType: 'academic_session',
          entityId: sessionId,
        },
        tx,
      );
      return row;
    }).catch((error) => {
      if (isUniqueViolation(error)) {
        throw new ConflictException('An academic session with this name already exists');
      }
      throw error;
    });
  }

  // --- Courses ---------------------------------------------------------------

  async listCourses(institutionId: string) {
    return this.db.withContext(institutionId, undefined, (tx) =>
      tx.select().from(courses).where(eq(courses.institutionId, institutionId)).orderBy(asc(courses.code)),
    );
  }

  async createCourse(institutionId: string, actorUserId: string, input: CreateCourseInput) {
    try {
      return await this.db.withContext(institutionId, actorUserId, async (tx) => {
        const [row] = await tx
          .insert(courses)
          .values({
            institutionId,
            code: input.code,
            title: input.title,
            description: input.description ?? null,
          })
          .returning();
        await this.audit.record(
          {
            institutionId,
            actorUserId,
            action: 'course.create',
            entityType: 'course',
            entityId: row.id,
          },
          tx,
        );
        return row;
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException('A course with this code already exists');
      }
      throw error;
    }
  }

  async updateCourse(
    institutionId: string,
    actorUserId: string,
    courseId: string,
    input: UpdateCourseInput,
  ) {
    try {
      return await this.db.withContext(institutionId, actorUserId, async (tx) => {
        const [row] = await tx
          .update(courses)
          .set({
            ...(input.code !== undefined ? { code: input.code } : {}),
            ...(input.title !== undefined ? { title: input.title } : {}),
            ...(input.description !== undefined ? { description: input.description } : {}),
            updatedAt: new Date(),
          })
          .where(eq(courses.id, courseId))
          .returning();
        if (!row) throw new NotFoundException('Course not found');
        await this.audit.record(
          {
            institutionId,
            actorUserId,
            action: 'course.update',
            entityType: 'course',
            entityId: courseId,
          },
          tx,
        );
        return row;
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException('A course with this code already exists');
      }
      throw error;
    }
  }

  async deleteCourse(institutionId: string, actorUserId: string, courseId: string): Promise<void> {
    await this.db.withContext(institutionId, actorUserId, async (tx) => {
      const [row] = await tx
        .delete(courses)
        .where(eq(courses.id, courseId))
        .returning({ id: courses.id });
      if (!row) throw new NotFoundException('Course not found');
      await this.audit.record(
        {
          institutionId,
          actorUserId,
          action: 'course.delete',
          entityType: 'course',
          entityId: courseId,
        },
        tx,
      );
    });
  }

  // --- Sections --------------------------------------------------------------

  async listSections(institutionId: string, subject: AccessSubject) {
    return this.db.withContext(institutionId, subject.userId, async (tx) =>
      tx
        .select({
          id: sections.id,
          name: sections.name,
          courseId: sections.courseId,
          courseCode: courses.code,
          courseTitle: courses.title,
          academicSessionId: sections.academicSessionId,
          academicSessionName: academicSessions.name,
          branchId: sections.branchId,
          branchName: branches.name,
          capacity: sections.capacity,
          createdAt: sections.createdAt,
        })
        .from(sections)
        .innerJoin(courses, eq(courses.id, sections.courseId))
        .innerJoin(academicSessions, eq(academicSessions.id, sections.academicSessionId))
        .leftJoin(branches, eq(branches.id, sections.branchId))
        .where(and(eq(sections.institutionId, institutionId), visibleSectionsWhere(subject)))
        .orderBy(asc(courses.code), asc(sections.name)),
    );
  }

  async getSection(institutionId: string, subject: AccessSubject, sectionId: string) {
    return this.db.withContext(institutionId, subject.userId, async (tx) => {
      const rows = await tx
        .select({
          id: sections.id,
          name: sections.name,
          courseId: sections.courseId,
          courseCode: courses.code,
          courseTitle: courses.title,
          academicSessionId: sections.academicSessionId,
          academicSessionName: academicSessions.name,
          branchId: sections.branchId,
          branchName: branches.name,
          capacity: sections.capacity,
        })
        .from(sections)
        .innerJoin(courses, eq(courses.id, sections.courseId))
        .innerJoin(academicSessions, eq(academicSessions.id, sections.academicSessionId))
        .leftJoin(branches, eq(branches.id, sections.branchId))
        .where(and(eq(sections.id, sectionId), visibleSectionsWhere(subject)))
        .limit(1);
      if (!rows[0]) throw new NotFoundException('Section not found');
      return rows[0];
    });
  }

  async createSection(institutionId: string, actorUserId: string, input: CreateSectionInput) {
    return this.db.withContext(institutionId, actorUserId, async (tx) => {
      const [course] = await tx
        .select({ id: courses.id })
        .from(courses)
        .where(eq(courses.id, input.courseId))
        .limit(1);
      if (!course) throw new NotFoundException('Course not found');

      let sessionId = input.academicSessionId;
      if (sessionId) {
        const [session] = await tx
          .select({ id: academicSessions.id })
          .from(academicSessions)
          .where(eq(academicSessions.id, sessionId))
          .limit(1);
        if (!session) throw new NotFoundException('Academic session not found');
      } else {
        const [active] = await tx
          .select({ id: academicSessions.id })
          .from(academicSessions)
          .where(
            and(
              eq(academicSessions.institutionId, institutionId),
              eq(academicSessions.isActive, true),
            ),
          )
          .limit(1);
        if (!active) {
          throw new BadRequestException(
            'No active academic session; create one or pass academicSessionId',
          );
        }
        sessionId = active.id;
      }

      if (input.branchId) {
        const [branch] = await tx
          .select({ id: branches.id })
          .from(branches)
          .where(eq(branches.id, input.branchId))
          .limit(1);
        if (!branch) throw new NotFoundException('Branch not found');
      }

      try {
        const [row] = await tx
          .insert(sections)
          .values({
            institutionId,
            courseId: input.courseId,
            academicSessionId: sessionId,
            branchId: input.branchId ?? null,
            name: input.name,
            capacity: input.capacity ?? null,
          })
          .returning();
        await this.audit.record(
          {
            institutionId,
            actorUserId,
            action: 'section.create',
            entityType: 'section',
            entityId: row.id,
          },
          tx,
        );
        return row;
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new ConflictException(
            'A section with this name already exists for the course and session',
          );
        }
        throw error;
      }
    });
  }

  async updateSection(
    institutionId: string,
    actorUserId: string,
    sectionId: string,
    input: UpdateSectionInput,
  ) {
    if (input.branchId) {
      const branchRows = await this.db.withContext(institutionId, actorUserId, (tx) =>
        tx.select({ id: branches.id }).from(branches).where(eq(branches.id, input.branchId as string)).limit(1),
      );
      if (!branchRows[0]) throw new NotFoundException('Branch not found');
    }
    return this.db.withContext(institutionId, actorUserId, async (tx) => {
      try {
        const [row] = await tx
          .update(sections)
          .set({
            ...(input.name !== undefined ? { name: input.name } : {}),
            ...(input.branchId !== undefined ? { branchId: input.branchId } : {}),
            ...(input.capacity !== undefined ? { capacity: input.capacity } : {}),
            updatedAt: new Date(),
          })
          .where(eq(sections.id, sectionId))
          .returning();
        if (!row) throw new NotFoundException('Section not found');
        await this.audit.record(
          {
            institutionId,
            actorUserId,
            action: 'section.update',
            entityType: 'section',
            entityId: sectionId,
          },
          tx,
        );
        return row;
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new ConflictException('A section with this name already exists');
        }
        throw error;
      }
    });
  }

  async deleteSection(institutionId: string, actorUserId: string, sectionId: string): Promise<void> {
    await this.db.withContext(institutionId, actorUserId, async (tx) => {
      const [row] = await tx
        .delete(sections)
        .where(eq(sections.id, sectionId))
        .returning({ id: sections.id });
      if (!row) throw new NotFoundException('Section not found');
      await this.audit.record(
        {
          institutionId,
          actorUserId,
          action: 'section.delete',
          entityType: 'section',
          entityId: sectionId,
        },
        tx,
      );
    });
  }

  // --- Section staff ---------------------------------------------------------

  private async resolveMember(
    tx: DatabaseTransaction,
    institutionId: string,
    input: { userId?: string; email?: string; phone?: string },
  ) {
    const condition = input.userId
      ? eq(users.id, input.userId)
      : input.email
        ? eq(users.email, input.email)
        : eq(users.phone, input.phone as string);
    const rows = await tx
      .select({
        userId: users.id,
        fullName: users.fullName,
        email: users.email,
        phone: users.phone,
        roleKey: roles.key,
        membershipStatus: memberships.status,
      })
      .from(memberships)
      .innerJoin(users, eq(users.id, memberships.userId))
      .innerJoin(roles, eq(roles.id, memberships.roleId))
      .where(and(eq(memberships.institutionId, institutionId), condition))
      .limit(1);
    const member = rows[0];
    if (!member) throw new NotFoundException('Institution member not found');
    if (member.membershipStatus !== 'active') {
      throw new BadRequestException('Member is not active in this institution');
    }
    return member;
  }

  async listStaff(institutionId: string, sectionId: string) {
    return this.db.withContext(institutionId, undefined, async (tx) => {
      const [section] = await tx
        .select({ id: sections.id })
        .from(sections)
        .where(eq(sections.id, sectionId))
        .limit(1);
      if (!section) throw new NotFoundException('Section not found');
      return tx
        .select({
          id: sectionStaff.id,
          userId: sectionStaff.userId,
          fullName: users.fullName,
          email: users.email,
          phone: users.phone,
          role: sectionStaff.role,
          createdAt: sectionStaff.createdAt,
        })
        .from(sectionStaff)
        .innerJoin(users, eq(users.id, sectionStaff.userId))
        .where(eq(sectionStaff.sectionId, sectionId))
        .orderBy(asc(sectionStaff.role), asc(users.fullName));
    });
  }

  async addStaff(
    institutionId: string,
    actorUserId: string,
    sectionId: string,
    input: AddSectionStaffInput,
  ) {
    return this.db.withContext(institutionId, actorUserId, async (tx) => {
      const [section] = await tx
        .select({ id: sections.id })
        .from(sections)
        .where(eq(sections.id, sectionId))
        .limit(1);
      if (!section) throw new NotFoundException('Section not found');
      const member = await this.resolveMember(tx, institutionId, input);
      const [existing] = await tx
        .select()
        .from(sectionStaff)
        .where(
          and(
            eq(sectionStaff.sectionId, sectionId),
            eq(sectionStaff.userId, member.userId),
            eq(sectionStaff.role, input.role),
          ),
        )
        .limit(1);
      if (existing) {
        return {
          id: existing.id,
          sectionId,
          userId: member.userId,
          fullName: member.fullName,
          email: member.email,
          phone: member.phone,
          role: existing.role,
          createdAt: existing.createdAt,
        };
      }
      const [row] = await tx
        .insert(sectionStaff)
        .values({
          institutionId,
          sectionId,
          userId: member.userId,
          role: input.role,
        })
        .returning();
      await this.audit.record(
        {
          institutionId,
          actorUserId,
          action: 'section_staff.add',
          entityType: 'section',
          entityId: sectionId,
          metadata: { userId: member.userId, role: input.role },
        },
        tx,
      );
      return {
        id: row.id,
        sectionId,
        userId: member.userId,
        fullName: member.fullName,
        email: member.email,
        phone: member.phone,
        role: row.role,
        createdAt: row.createdAt,
      };
    });
  }

  async removeStaff(
    institutionId: string,
    actorUserId: string,
    sectionId: string,
    targetUserId: string,
    role?: string,
  ): Promise<void> {
    if (role !== undefined && role !== 'teacher' && role !== 'ta') {
      throw new BadRequestException('role must be teacher or ta');
    }
    await this.db.withContext(institutionId, actorUserId, async (tx) => {
      const conditions = [
        eq(sectionStaff.sectionId, sectionId),
        eq(sectionStaff.userId, targetUserId),
      ];
      if (role) conditions.push(eq(sectionStaff.role, role as 'teacher' | 'ta'));
      const rows = await tx
        .delete(sectionStaff)
        .where(and(...conditions))
        .returning({ id: sectionStaff.id });
      if (rows.length === 0) throw new NotFoundException('Section staff assignment not found');
      await this.audit.record(
        {
          institutionId,
          actorUserId,
          action: 'section_staff.remove',
          entityType: 'section',
          entityId: sectionId,
          metadata: { userId: targetUserId, role: role ?? null },
        },
        tx,
      );
    });
  }

  // --- Enrollments -----------------------------------------------------------

  async listEnrollments(institutionId: string, sectionId: string) {
    return this.db.withContext(institutionId, undefined, async (tx) => {
      const [section] = await tx
        .select({ id: sections.id })
        .from(sections)
        .where(eq(sections.id, sectionId))
        .limit(1);
      if (!section) throw new NotFoundException('Section not found');
      return tx
        .select({
          id: enrollments.id,
          sectionId: enrollments.sectionId,
          studentUserId: enrollments.studentUserId,
          fullName: users.fullName,
          email: users.email,
          phone: users.phone,
          rollNumber: enrollments.rollNumber,
          status: enrollments.status,
          enrolledAt: enrollments.enrolledAt,
        })
        .from(enrollments)
        .innerJoin(users, eq(users.id, enrollments.studentUserId))
        .where(eq(enrollments.sectionId, sectionId))
        .orderBy(asc(enrollments.rollNumber), asc(users.fullName));
    });
  }

  async addEnrollment(
    institutionId: string,
    actorUserId: string,
    sectionId: string,
    input: AddEnrollmentInput,
  ) {
    try {
      return await this.db.withContext(institutionId, actorUserId, async (tx) => {
        const [section] = await tx
          .select({ id: sections.id })
          .from(sections)
          .where(eq(sections.id, sectionId))
          .limit(1);
        if (!section) throw new NotFoundException('Section not found');
        const member = await this.resolveMember(tx, institutionId, {
          userId: input.studentUserId,
          email: input.email,
          phone: input.phone,
        });
        if (member.roleKey !== 'student') {
          throw new BadRequestException('Only active student members can be enrolled');
        }
        const [existing] = await tx
          .select()
          .from(enrollments)
          .where(
            and(
              eq(enrollments.sectionId, sectionId),
              eq(enrollments.studentUserId, member.userId),
            ),
          )
          .limit(1);
        if (existing) {
          const [updated] = await tx
            .update(enrollments)
            .set({
              rollNumber: input.rollNumber ?? existing.rollNumber,
              status: input.status ?? existing.status,
            })
            .where(eq(enrollments.id, existing.id))
            .returning();
          return {
            ...updated,
            fullName: member.fullName,
            email: member.email,
            phone: member.phone,
          };
        }
        const [row] = await tx
          .insert(enrollments)
          .values({
            institutionId,
            sectionId,
            studentUserId: member.userId,
            rollNumber: input.rollNumber ?? null,
            status: input.status ?? 'active',
          })
          .returning();
        await this.audit.record(
          {
            institutionId,
            actorUserId,
            action: 'enrollment.add',
            entityType: 'section',
            entityId: sectionId,
            metadata: { studentUserId: member.userId },
          },
          tx,
        );
        return {
          ...row,
          fullName: member.fullName,
          email: member.email,
          phone: member.phone,
        };
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        const { constraint } = pgErrorInfo(error);
        throw new ConflictException(
          constraint?.includes('roll') ? 'Roll number is already in use' : 'Student is already enrolled',
        );
      }
      throw error;
    }
  }

  async updateEnrollment(
    institutionId: string,
    actorUserId: string,
    sectionId: string,
    studentUserId: string,
    input: UpdateEnrollmentInput,
  ) {
    try {
      return await this.db.withContext(institutionId, actorUserId, async (tx) => {
        const [row] = await tx
          .update(enrollments)
          .set({
            ...(input.rollNumber !== undefined ? { rollNumber: input.rollNumber } : {}),
            ...(input.status !== undefined ? { status: input.status } : {}),
          })
          .where(
            and(eq(enrollments.sectionId, sectionId), eq(enrollments.studentUserId, studentUserId)),
          )
          .returning();
        if (!row) throw new NotFoundException('Enrollment not found');
        await this.audit.record(
          {
            institutionId,
            actorUserId,
            action: 'enrollment.update',
            entityType: 'section',
            entityId: sectionId,
            metadata: { studentUserId, ...input },
          },
          tx,
        );
        return row;
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException('Roll number is already in use');
      }
      throw error;
    }
  }

  async removeEnrollment(
    institutionId: string,
    actorUserId: string,
    sectionId: string,
    studentUserId: string,
  ): Promise<void> {
    await this.db.withContext(institutionId, actorUserId, async (tx) => {
      const [row] = await tx
        .delete(enrollments)
        .where(
          and(eq(enrollments.sectionId, sectionId), eq(enrollments.studentUserId, studentUserId)),
        )
        .returning({ id: enrollments.id });
      if (!row) throw new NotFoundException('Enrollment not found');
      await this.audit.record(
        {
          institutionId,
          actorUserId,
          action: 'enrollment.remove',
          entityType: 'section',
          entityId: sectionId,
          metadata: { studentUserId },
        },
        tx,
      );
    });
  }

  // --- Calendar days ---------------------------------------------------------

  async listCalendarDays(institutionId: string, from?: string, to?: string) {
    const conditions = [eq(calendarDays.institutionId, institutionId)];
    if (from) conditions.push(gte(calendarDays.day, from));
    if (to) conditions.push(lte(calendarDays.day, to));
    return this.db.withContext(institutionId, undefined, (tx) =>
      tx
        .select()
        .from(calendarDays)
        .where(and(...conditions))
        .orderBy(asc(calendarDays.day)),
    );
  }

  async upsertCalendarDay(
    institutionId: string,
    actorUserId: string,
    input: UpsertCalendarDayInput,
  ) {
    return this.db.withContext(institutionId, actorUserId, async (tx) => {
      const [row] = await tx
        .insert(calendarDays)
        .values({
          institutionId,
          day: input.day,
          kind: input.kind,
          note: input.note ?? null,
        })
        .onConflictDoUpdate({
          target: [calendarDays.institutionId, calendarDays.day],
          set: { kind: input.kind, note: input.note ?? null },
        })
        .returning();
      await this.audit.record(
        {
          institutionId,
          actorUserId,
          action: 'calendar_day.upsert',
          entityType: 'calendar_day',
          entityId: row.id,
          metadata: { day: input.day, kind: input.kind },
        },
        tx,
      );
      return row;
    });
  }

  async deleteCalendarDay(institutionId: string, actorUserId: string, day: string): Promise<void> {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new BadRequestException('Invalid day');
    await this.db.withContext(institutionId, actorUserId, async (tx) => {
      const [row] = await tx
        .delete(calendarDays)
        .where(and(eq(calendarDays.institutionId, institutionId), eq(calendarDays.day, day)))
        .returning({ id: calendarDays.id });
      if (!row) throw new NotFoundException('Calendar day not found');
      await this.audit.record(
        {
          institutionId,
          actorUserId,
          action: 'calendar_day.delete',
          entityType: 'calendar_day',
          entityId: row.id,
          metadata: { day },
        },
        tx,
      );
    });
  }
}

export function assertSectionAccess(condition: boolean): void {
  if (!condition) {
    throw new ForbiddenException({
      title: 'Forbidden',
      detail: 'You do not have access to this section.',
      code: 'permission_denied',
    });
  }
}

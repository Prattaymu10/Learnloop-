import {
  boolean,
  date,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { branches, institutions, users } from './tenancy.js';

/**
 * Academic structure (LearnLoop §2.1, §13.1):
 * Academic Session → Course → Section (batch) → Enrollment.
 */

export type CalendarDayKind = 'holiday' | 'exam_week' | 'working_day';
export type SectionStaffRole = 'teacher' | 'ta';
export type EnrollmentStatus = 'active' | 'withdrawn' | 'completed';

export const academicSessions = pgTable(
  'academic_sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    institutionId: uuid('institution_id')
      .notNull()
      .references(() => institutions.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    startsOn: date('starts_on', { mode: 'string' }).notNull(),
    endsOn: date('ends_on', { mode: 'string' }).notNull(),
    isActive: boolean('is_active').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [uniqueIndex('academic_sessions_institution_name_uq').on(t.institutionId, t.name)],
);

export const calendarDays = pgTable(
  'calendar_days',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    institutionId: uuid('institution_id')
      .notNull()
      .references(() => institutions.id, { onDelete: 'cascade' }),
    day: date('day', { mode: 'string' }).notNull(),
    kind: text('kind').$type<CalendarDayKind>().notNull(),
    note: text('note'),
  },
  (t) => [
    uniqueIndex('calendar_days_institution_day_uq').on(t.institutionId, t.day),
    index('calendar_days_institution_kind_idx').on(t.institutionId, t.kind),
  ],
);

export const courses = pgTable(
  'courses',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    institutionId: uuid('institution_id')
      .notNull()
      .references(() => institutions.id, { onDelete: 'cascade' }),
    code: text('code').notNull(),
    title: text('title').notNull(),
    description: text('description'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [uniqueIndex('courses_institution_code_uq').on(t.institutionId, t.code)],
);

export const sections = pgTable(
  'sections',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    institutionId: uuid('institution_id')
      .notNull()
      .references(() => institutions.id, { onDelete: 'cascade' }),
    courseId: uuid('course_id')
      .notNull()
      .references(() => courses.id, { onDelete: 'cascade' }),
    academicSessionId: uuid('academic_session_id')
      .notNull()
      .references(() => academicSessions.id, { onDelete: 'restrict' }),
    /** null for legacy/unbranched sections; branch-scoped admins only see branches in their scope */
    branchId: uuid('branch_id').references(() => branches.id, { onDelete: 'set null' }),
    name: text('name').notNull(),
    capacity: integer('capacity'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    uniqueIndex('sections_session_course_name_uq').on(t.academicSessionId, t.courseId, t.name),
    index('sections_institution_course_idx').on(t.institutionId, t.courseId),
    index('sections_institution_session_idx').on(t.institutionId, t.academicSessionId),
    index('sections_institution_branch_idx').on(t.institutionId, t.branchId),
  ],
);

export const sectionStaff = pgTable(
  'section_staff',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    institutionId: uuid('institution_id')
      .notNull()
      .references(() => institutions.id, { onDelete: 'cascade' }),
    sectionId: uuid('section_id')
      .notNull()
      .references(() => sections.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: text('role').$type<SectionStaffRole>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('section_staff_section_user_role_uq').on(t.sectionId, t.userId, t.role),
    index('section_staff_institution_user_idx').on(t.institutionId, t.userId),
  ],
);

export const enrollments = pgTable(
  'enrollments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    institutionId: uuid('institution_id')
      .notNull()
      .references(() => institutions.id, { onDelete: 'cascade' }),
    sectionId: uuid('section_id')
      .notNull()
      .references(() => sections.id, { onDelete: 'cascade' }),
    studentUserId: uuid('student_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** Institution roll / admission number; natural idempotency key for bulk onboarding. */
    rollNumber: text('roll_number'),
    status: text('status').$type<EnrollmentStatus>().notNull().default('active'),
    enrolledAt: timestamp('enrolled_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('enrollments_section_student_uq').on(t.sectionId, t.studentUserId),
    uniqueIndex('enrollments_institution_roll_uq').on(t.institutionId, t.rollNumber),
    index('enrollments_institution_student_idx').on(t.institutionId, t.studentUserId),
  ],
);

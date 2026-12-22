import {
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { sections } from './academic.js';
import { institutions, users } from './tenancy.js';

/**
 * Minimal assessment tables introduced with the Phase 1 Step 4 ABAC layer
 * (FR-1.8/1.9). Full assignment, exam and grading modules build on these in
 * Phases 4 and 5:
 *  - `exams` drives the exam-window and "tutor locked during exam" time rules
 *  - `grades` carries `published_at`; drafts are invisible to students/parents
 */

export const exams = pgTable(
  'exams',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    institutionId: uuid('institution_id')
      .notNull()
      .references(() => institutions.id, { onDelete: 'cascade' }),
    sectionId: uuid('section_id')
      .notNull()
      .references(() => sections.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    startsAt: timestamp('starts_at', { withTimezone: true }).notNull(),
    endsAt: timestamp('ends_at', { withTimezone: true }).notNull(),
    createdByUserId: uuid('created_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    index('exams_institution_section_idx').on(t.institutionId, t.sectionId),
    index('exams_institution_window_idx').on(t.institutionId, t.startsAt, t.endsAt),
  ],
);

export const grades = pgTable(
  'grades',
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
    title: text('title').notNull(),
    score: integer('score').notNull(),
    maxScore: integer('max_score').notNull(),
    version: integer('version').notNull().default(1),
    /** null = draft; students/parents only see rows where published_at <= now() */
    publishedAt: timestamp('published_at', { withTimezone: true }),
    createdByUserId: uuid('created_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    index('grades_institution_section_idx').on(t.institutionId, t.sectionId),
    index('grades_institution_student_idx').on(t.institutionId, t.studentUserId),
    index('grades_institution_published_idx').on(t.institutionId, t.publishedAt),
  ],
);

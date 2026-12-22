import { describe, expect, it } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { AccessSubject } from '@learnloop/shared';
import { visibleGradesWhere, visibleSectionsWhere } from './visibility';

const dialect = new PgDialect();
const NOW = new Date('2026-06-01T10:00:00.000Z');

function subject(
  scopes: Record<string, string>,
  branchScope: string[] | null = null,
): AccessSubject {
  return {
    userId: '11111111-1111-4111-8111-111111111111',
    institutionId: '44444444-4444-4444-8444-444444444444',
    role: 'test',
    scopes,
    branchScope,
  };
}

function compile(condition: ReturnType<typeof visibleGradesWhere>) {
  const query = dialect.sqlToQuery(condition);
  return { sql: query.sql.toLowerCase(), params: query.params };
}

describe('visibleSectionsWhere', () => {
  it('fails closed when content:view is not granted', () => {
    const compiled = compile(visibleSectionsWhere(subject({})));
    expect(compiled.sql).toContain('false');
    expect(compiled.params).toHaveLength(0);
  });

  it('maps every staff/student/guardian scope to a SQL relationship predicate', () => {
    const all = compile(visibleSectionsWhere(subject({ 'content:view': 'all' })));
    expect(all.sql).not.toContain('false');

    const own = compile(visibleSectionsWhere(subject({ 'content:view': 'own_sections' })));
    expect(own.sql).toContain('section_staff');
    expect(own.sql).toContain(`"role" = 'teacher'`);
    expect(own.params).toContain('11111111-1111-4111-8111-111111111111');

    const assigned = compile(visibleSectionsWhere(subject({ 'content:view': 'assigned' })));
    expect(assigned.sql).toContain('section_staff');
    expect(assigned.sql).toContain(`"role" = 'ta'`);

    const enrolled = compile(visibleSectionsWhere(subject({ 'content:view': 'enrolled' })));
    expect(enrolled.sql).toContain('enrollments');
    expect(enrolled.sql).toContain(`"status" = 'active'`);

    const child = compile(visibleSectionsWhere(subject({ 'content:view': 'child' })));
    expect(child.sql).toContain('guardian_links');
    expect(child.sql).toContain('"guardian_links"."institution_id" = "enrollments"."institution_id"');
  });

  it('applies branch scope to section rows', () => {
    const branchId = '55555555-5555-4555-8555-555555555555';
    const compiled = compile(
      visibleSectionsWhere(subject({ 'content:view': 'all' }, [branchId])),
    );
    expect(compiled.sql).toContain('"sections"."branch_id"');
    expect(compiled.params).toContain(branchId);

    const emptyScope = compile(visibleSectionsWhere(subject({ 'content:view': 'all' }, [])));
    expect(emptyScope.sql).toContain('false');
  });
});

describe('visibleGradesWhere', () => {
  it('rejects an invalid `now` date', () => {
    expect(() => visibleGradesWhere(subject({}), new Date('not a date'))).toThrow();
  });

  it('fails closed when grade:view is not granted', () => {
    const compiled = compile(visibleGradesWhere(subject({}), NOW));
    expect(compiled.sql).toContain('false');
    expect(compiled.params).toHaveLength(0);
  });

  it('lets staff see draft grades only in their assigned sections', () => {
    const teacher = compile(
      visibleGradesWhere(subject({ 'grade:view': 'own_sections' }), NOW),
    );
    expect(teacher.sql).toContain('section_staff');
    expect(teacher.sql).toContain(`"role" = 'teacher'`);
    expect(teacher.sql).not.toContain('published_at');

    const ta = compile(visibleGradesWhere(subject({ 'grade:view': 'assigned' }), NOW));
    expect(ta.sql).toContain(`"role" = 'ta'`);
  });

  it('restricts students to their own published grades at or before now', () => {
    const compiled = compile(visibleGradesWhere(subject({ 'grade:view': 'own_published' }), NOW));
    expect(compiled.sql).toContain('"grades"."student_user_id"');
    expect(compiled.sql).toContain('"grades"."published_at" is not null');
    expect(compiled.sql).toContain('<= $');
    expect(compiled.params).toContain('11111111-1111-4111-8111-111111111111');
    expect(compiled.params).toContainEqual(NOW);
  });

  it('restricts guardians to linked children published grades', () => {
    const compiled = compile(visibleGradesWhere(subject({ 'grade:view': 'child_published' }), NOW));
    expect(compiled.sql).toContain('guardian_links');
    expect(compiled.sql).toContain('"published_at" is not null');
    expect(compiled.params).toContain('11111111-1111-4111-8111-111111111111');
    expect(compiled.params).toContainEqual(NOW);
  });

  it('applies branch scope through the grade section', () => {
    const branchId = '55555555-5555-4555-8555-555555555555';
    const compiled = compile(
      visibleGradesWhere(subject({ 'grade:view': 'all' }, [branchId]), NOW),
    );
    expect(compiled.sql).toContain('"sections"."branch_id"');
    expect(compiled.params).toContain(branchId);
  });
});

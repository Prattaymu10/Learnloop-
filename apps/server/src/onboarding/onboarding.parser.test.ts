import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import {
  csvEscape,
  mapSheetRows,
  normalizeHeader,
  parseCsv,
  parseOnboardingFile,
  validateOnboardingRow,
} from './onboarding.parser';

describe('onboarding CSV parsing', () => {
  it('parses RFC 4180 CSV including quotes, escaped quotes and embedded newlines', () => {
    const rows = parseCsv(
      'name,roll,section,guardian\r\n"Doe, Jane","R-1","A","+8801712345678"\r\n"O""Neil",R-2,A,\r\n"Multi\nLine",R-3,A,\n',
    );
    expect(rows).toEqual([
      { rowNumber: 1, cells: ['name', 'roll', 'section', 'guardian'] },
      { rowNumber: 2, cells: ['Doe, Jane', 'R-1', 'A', '+8801712345678'] },
      { rowNumber: 3, cells: ['O"Neil', 'R-2', 'A', ''] },
      { rowNumber: 4, cells: ['Multi\nLine', 'R-3', 'A', ''] },
    ]);
  });

  it('skips blank lines and strips a UTF-8 BOM', () => {
    const rows = parseCsv('\uFEFFname,roll,section\n\nA,R-1,S1\n   \n');
    expect(rows).toHaveLength(2);
    expect(rows[0].cells[0]).toBe('name');
    expect(rows[1].cells).toEqual(['A', 'R-1', 'S1']);
  });

  it('normalizes headers and maps aliases to the canonical columns', () => {
    expect(normalizeHeader('  Guardian Phone ')).toBe('guardian_phone');
    const mapped = mapSheetRows([
      { rowNumber: 1, cells: ['Full Name', 'Roll No', 'Section', 'Parent Mobile'] },
      { rowNumber: 2, cells: [' Ayesha Rahman ', ' R-001 ', ' A ', ' +880 1712-345678 '] },
    ]);
    expect(mapped.fileErrors).toEqual([]);
    expect(mapped.rows).toEqual([
      {
        row: 2,
        name: 'Ayesha Rahman',
        roll: 'R-001',
        section: 'A',
        guardianPhone: '+880 1712-345678',
      },
    ]);
  });

  it('allows omitting the guardian phone column (invite optional per row)', () => {
    const mapped = mapSheetRows([
      { rowNumber: 1, cells: ['name', 'roll', 'section'] },
      { rowNumber: 2, cells: ['Ayesha', 'R-1', 'A'] },
    ]);
    expect(mapped.fileErrors).toEqual([]);
    expect(mapped.rows[0].guardianPhone).toBe('');
  });

  it('reports missing required headers instead of guessing', () => {
    const mapped = mapSheetRows([
      { rowNumber: 1, cells: ['name', 'roll', 'guardian_phone'] },
      { rowNumber: 2, cells: ['A', 'R-1', '+8801712345678'] },
    ]);
    expect(mapped.rows).toEqual([]);
    expect(mapped.fileErrors[0]).toMatch(/Missing required column\(s\): section/);
  });

  it('reports an empty file and a header-only file', () => {
    expect(mapSheetRows([]).fileErrors[0]).toMatch(/empty/);
    expect(mapSheetRows([{ rowNumber: 1, cells: ['name', 'roll', 'section'] }]).fileErrors[0]).toMatch(
      /no student rows/,
    );
  });
});

describe('onboarding file parsing', () => {
  it('parses a UTF-8 CSV buffer', async () => {
    const csv = 'name,roll,section,guardian phone\nAyesha,R-1,A,+8801712345678\n';
    const parsed = await parseOnboardingFile('students.csv', Buffer.from(csv, 'utf8'));
    expect(parsed.fileErrors).toEqual([]);
    expect(parsed.rows).toHaveLength(1);
    expect(parsed.rows[0]).toMatchObject({ row: 2, name: 'Ayesha', roll: 'R-1', section: 'A' });
  });

  it('parses an .xlsx workbook and converts numeric roll / phone cells to text', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Students');
    sheet.addRow(['Name', 'Roll', 'Section', 'Guardian Phone']);
    sheet.addRow(['Ayesha', 101, 'A', '+8801712345678']);
    sheet.addRow([{ richText: [{ text: 'Rafi' }, { text: ' Ahmed' }] }, 'R-2', 'B', '']);
    const buffer = Buffer.from((await workbook.xlsx.writeBuffer()) as ArrayBuffer);

    const parsed = await parseOnboardingFile('students.xlsx', buffer);
    expect(parsed.fileErrors).toEqual([]);
    expect(parsed.rows).toEqual([
      { row: 2, name: 'Ayesha', roll: '101', section: 'A', guardianPhone: '+8801712345678' },
      { row: 3, name: 'Rafi Ahmed', roll: 'R-2', section: 'B', guardianPhone: '' },
    ]);
  });

  it('rejects unsupported extensions, empty buffers, bad UTF-8 and fake xlsx content', async () => {
    expect((await parseOnboardingFile('students.txt', Buffer.from('x'))).fileErrors[0]).toMatch(
      /Unsupported file type/,
    );
    expect((await parseOnboardingFile('students.csv', Buffer.alloc(0))).fileErrors[0]).toMatch(
      /empty/,
    );
    expect(
      (await parseOnboardingFile('students.csv', Buffer.from([0xff, 0xfe, 0xfd]))).fileErrors[0],
    ).toMatch(/UTF-8/);
    expect(
      (await parseOnboardingFile('students.xlsx', Buffer.from('not a zip'))).fileErrors[0],
    ).toMatch(/does not match an \.xlsx/);
    expect(
      (await parseOnboardingFile('students.xlsx', Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00]))).fileErrors[0],
    ).toMatch(/Could not read the Excel/);
  });
});

describe('onboarding row validation', () => {
  const base = { row: 2, name: 'Ayesha', roll: 'R-1', section: 'A', guardianPhone: '' };

  it('normalizes guardian phones and treats an empty phone as "no invite"', () => {
    expect(validateOnboardingRow(base)).toEqual({
      row: { row: 2, name: 'Ayesha', roll: 'R-1', section: 'A', guardianPhone: null },
    });
    expect(
      validateOnboardingRow({ ...base, guardianPhone: ' +880 1712-345678 ' }).row?.guardianPhone,
    ).toBe('+8801712345678');
  });

  it('reports every missing/invalid field with a readable message', () => {
    const result = validateOnboardingRow({
      row: 5,
      name: '',
      roll: 'x'.repeat(65),
      section: '',
      guardianPhone: '01712345678',
    });
    expect(result.row).toBeUndefined();
    expect(result.error).toContain('name is required');
    expect(result.error).toContain('roll must be at most 64 characters');
    expect(result.error).toContain('section is required');
    expect(result.error).toContain('guardian phone must be in E.164 format');
  });

  it('escapes CSV values safely for the downloadable error report', () => {
    expect(csvEscape('plain')).toBe('plain');
    expect(csvEscape('a,b')).toBe('"a,b"');
    expect(csvEscape('say "hi"')).toBe('"say ""hi"""');
    expect(csvEscape('line1\nline2')).toBe('"line1\nline2"');
  });
});

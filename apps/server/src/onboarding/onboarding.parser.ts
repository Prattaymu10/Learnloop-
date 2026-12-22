import ExcelJS from 'exceljs';
import { normalizePhone, PHONE_PATTERN } from '../auth/auth.schemas';

export const ONBOARDING_MAX_ROWS = 5000;

export interface SheetRow {
  rowNumber: number;
  cells: string[];
}

export interface RawOnboardingRow {
  row: number;
  name: string;
  roll: string;
  section: string;
  guardianPhone: string;
}

export interface ValidatedOnboardingRow {
  row: number;
  name: string;
  roll: string;
  section: string;
  guardianPhone: string | null;
}

export interface ParsedOnboardingFile {
  rows: RawOnboardingRow[];
  fileErrors: string[];
}

export interface RowValidationResult {
  row?: ValidatedOnboardingRow;
  error?: string;
}

const HEADER_ALIASES = {
  name: ['name', 'full_name', 'student_name', 'student', 'fullname'],
  roll: ['roll', 'roll_no', 'roll_number', 'rollnumber', 'admission_no', 'admission_number', 'student_id'],
  section: ['section', 'section_name', 'class', 'batch', 'group'],
  guardianPhone: [
    'guardian_phone',
    'guardian_phone_number',
    'guardian_mobile',
    'guardianphone',
    'guardian_contact',
    'parent_phone',
    'parent_mobile',
    'father_phone',
    'mother_phone',
  ],
} as const;

export function normalizeHeader(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

/** RFC 4180-style CSV parser (quoted fields, escaped quotes, embedded newlines). */
export function parseCsv(input: string): SheetRow[] {
  const text = input.replace(/^\uFEFF/, '');
  const rows: SheetRow[] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let line = 1;
  let recordStartLine = 1;

  const pushRecord = () => {
    row.push(field);
    field = '';
    if (row.some((cell) => cell.trim() !== '')) {
      rows.push({ rowNumber: recordStartLine, cells: row });
    }
    row = [];
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        if (ch === '\n') line += 1;
        else if (ch === '\r' && text[i + 1] !== '\n') line += 1;
        field += ch;
      }
      continue;
    }
    if (ch === '"' && field.length === 0) {
      inQuotes = true;
      continue;
    }
    if (ch === ',') {
      row.push(field);
      field = '';
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      pushRecord();
      line += 1;
      recordStartLine = line;
      continue;
    }
    field += ch;
  }
  if (field.length > 0 || row.length > 0) pushRecord();
  return rows;
}

function cellToString(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === 'object') {
    const record = value as {
      text?: unknown;
      result?: unknown;
      richText?: Array<{ text?: string }>;
    };
    if (typeof record.text === 'string') return record.text;
    if (record.result !== undefined && record.result !== null) {
      return cellToString(record.result);
    }
    if (Array.isArray(record.richText)) {
      return record.richText.map((part) => part.text ?? '').join('');
    }
  }
  return '';
}

async function parseExcelRows(buffer: Buffer): Promise<SheetRow[]> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer as unknown as ArrayBuffer);
  const sheet = workbook.worksheets[0];
  if (!sheet) return [];
  const rows: SheetRow[] = [];
  for (let rowIndex = 1; rowIndex <= sheet.rowCount; rowIndex += 1) {
    const row = sheet.getRow(rowIndex);
    const cells: string[] = [];
    for (let columnIndex = 1; columnIndex <= sheet.columnCount; columnIndex += 1) {
      cells.push(cellToString(row.getCell(columnIndex).value));
    }
    if (cells.some((cell) => cell.trim() !== '')) {
      rows.push({ rowNumber: rowIndex, cells });
    }
  }
  return rows;
}

export function mapSheetRows(sheetRows: SheetRow[]): ParsedOnboardingFile {
  if (sheetRows.length === 0) {
    return { rows: [], fileErrors: ['The file is empty.'] };
  }
  const [headerRow, ...dataRows] = sheetRows;
  const headers = headerRow.cells.map(normalizeHeader);
  const indexOf = (aliases: readonly string[]) =>
    headers.findIndex((header) => aliases.includes(header));

  const nameIndex = indexOf(HEADER_ALIASES.name);
  const rollIndex = indexOf(HEADER_ALIASES.roll);
  const sectionIndex = indexOf(HEADER_ALIASES.section);
  const guardianPhoneIndex = indexOf(HEADER_ALIASES.guardianPhone);

  const missing: string[] = [];
  if (nameIndex === -1) missing.push('name');
  if (rollIndex === -1) missing.push('roll');
  if (sectionIndex === -1) missing.push('section');
  if (missing.length > 0) {
    return {
      rows: [],
      fileErrors: [
        `Missing required column(s): ${missing.join(', ')}. Expected headers: name, roll, section, guardian phone.`,
      ],
    };
  }
  if (dataRows.length === 0) {
    return { rows: [], fileErrors: ['The file has a header row but no student rows.'] };
  }
  if (dataRows.length > ONBOARDING_MAX_ROWS) {
    return {
      rows: [],
      fileErrors: [
        `The file contains ${dataRows.length} rows; the maximum is ${ONBOARDING_MAX_ROWS} rows per upload.`,
      ],
    };
  }

  const rows: RawOnboardingRow[] = dataRows.map((row) => ({
    row: row.rowNumber,
    name: (row.cells[nameIndex] ?? '').trim(),
    roll: (row.cells[rollIndex] ?? '').trim(),
    section: (row.cells[sectionIndex] ?? '').trim(),
    guardianPhone:
      guardianPhoneIndex === -1 ? '' : (row.cells[guardianPhoneIndex] ?? '').trim(),
  }));
  return { rows, fileErrors: [] };
}

export async function parseOnboardingFile(
  filename: string,
  buffer: Buffer,
): Promise<ParsedOnboardingFile> {
  if (buffer.length === 0) {
    return { rows: [], fileErrors: ['The uploaded file is empty.'] };
  }
  const extension = filename.toLowerCase().split('.').pop() ?? '';

  if (extension === 'csv') {
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    } catch {
      return { rows: [], fileErrors: ['CSV file must be UTF-8 encoded.'] };
    }
    if (text.includes('\u0000')) {
      return { rows: [], fileErrors: ['CSV file must be UTF-8 text.'] };
    }
    return mapSheetRows(parseCsv(text));
  }

  if (extension === 'xlsx') {
    const isZip =
      buffer.length >= 4 &&
      buffer[0] === 0x50 &&
      buffer[1] === 0x4b &&
      buffer[2] === 0x03 &&
      buffer[3] === 0x04;
    if (!isZip) {
      return { rows: [], fileErrors: ['File content does not match an .xlsx workbook.'] };
    }
    try {
      return mapSheetRows(await parseExcelRows(buffer));
    } catch {
      return {
        rows: [],
        fileErrors: ['Could not read the Excel workbook. Upload a valid .xlsx file.'],
      };
    }
  }

  return {
    rows: [],
    fileErrors: ['Unsupported file type. Upload a .csv or .xlsx file.'],
  };
}

/** Validates one raw onboarding row before any DB work. */
export function validateOnboardingRow(raw: RawOnboardingRow): RowValidationResult {
  const problems: string[] = [];
  if (!raw.name) problems.push('name is required');
  else if (raw.name.length > 120) problems.push('name must be at most 120 characters');

  if (!raw.roll) problems.push('roll is required');
  else if (raw.roll.length > 64) problems.push('roll must be at most 64 characters');

  if (!raw.section) problems.push('section is required');
  else if (raw.section.length > 80) problems.push('section must be at most 80 characters');

  let guardianPhone: string | null = null;
  if (raw.guardianPhone) {
    const normalized = normalizePhone(raw.guardianPhone);
    if (!PHONE_PATTERN.test(normalized)) {
      problems.push('guardian phone must be in E.164 format, e.g. +8801712345678');
    } else {
      guardianPhone = normalized;
    }
  }

  if (problems.length > 0) return { error: problems.join('; ') };
  return {
    row: {
      row: raw.row,
      name: raw.name,
      roll: raw.roll,
      section: raw.section,
      guardianPhone,
    },
  };
}

export function csvEscape(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

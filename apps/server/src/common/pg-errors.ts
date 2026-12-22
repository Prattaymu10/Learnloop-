/** Extracts Postgres error metadata across Drizzle's error wrapping (`cause` chain). */
export interface PgErrorInfo {
  code?: string;
  constraint?: string;
}

export function pgErrorInfo(error: unknown): PgErrorInfo {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current && typeof current === 'object'; depth += 1) {
    const record = current as { code?: unknown; constraint?: unknown; cause?: unknown };
    if (typeof record.code === 'string') {
      return {
        code: record.code,
        ...(typeof record.constraint === 'string' ? { constraint: record.constraint } : {}),
      };
    }
    current = record.cause;
  }
  return {};
}

export function isUniqueViolation(error: unknown): boolean {
  return pgErrorInfo(error).code === '23505';
}

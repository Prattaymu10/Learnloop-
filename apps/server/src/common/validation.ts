import { BadRequestException } from '@nestjs/common';
import type { ZodType } from 'zod';

export interface ValidationIssue {
  path: string;
  message: string;
}

/** Parses untrusted input with a Zod schema, throwing a 400 with per-field errors. */
export function parseInput<T>(schema: ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input ?? {});
  if (!result.success) {
    const errors: ValidationIssue[] = result.error.issues.map((issue) => ({
      path: issue.path.join('.'),
      message: issue.message,
    }));
    throw new BadRequestException({
      title: 'Validation failed',
      detail: 'The request payload is invalid.',
      errors,
    });
  }
  return result.data;
}

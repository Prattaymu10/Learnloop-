import { z } from 'zod';

export const createLessonSchema = z.object({
  sectionId: z.string().uuid(),
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().max(2000).optional().nullable(),
  filename: z.string().trim().min(1).max(255),
  sizeBytes: z.number().int().positive(),
  mimeType: z.string().trim().max(200).optional().nullable(),
  expectedSha256: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/, 'expectedSha256 must be a 64-character hex digest')
    .optional()
    .nullable(),
});
export type CreateLessonInput = z.infer<typeof createLessonSchema>;

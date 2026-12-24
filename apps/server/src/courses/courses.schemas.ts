import { z } from 'zod';

const dateString = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected an ISO date (YYYY-MM-DD)');

export const createAcademicSessionSchema = z.object({
  name: z.string().trim().min(1).max(120),
  startsOn: dateString,
  endsOn: dateString,
  isActive: z.boolean().optional(),
});
export type CreateAcademicSessionInput = z.infer<typeof createAcademicSessionSchema>;

export const updateAcademicSessionSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    startsOn: dateString.optional(),
    endsOn: dateString.optional(),
    isActive: z.boolean().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, 'At least one field is required');
export type UpdateAcademicSessionInput = z.infer<typeof updateAcademicSessionSchema>;

export const createCourseSchema = z.object({
  code: z.string().trim().min(1).max(32).regex(/^[A-Za-z0-9_-]+$/, 'Use letters, numbers, _ or -'),
  title: z.string().trim().min(1).max(160),
  description: z.string().trim().max(2000).optional().nullable(),
});
export type CreateCourseInput = z.infer<typeof createCourseSchema>;

export const updateCourseSchema = z
  .object({
    code: z
      .string()
      .trim()
      .min(1)
      .max(32)
      .regex(/^[A-Za-z0-9_-]+$/, 'Use letters, numbers, _ or -')
      .optional(),
    title: z.string().trim().min(1).max(160).optional(),
    description: z.string().trim().max(2000).optional().nullable(),
  })
  .refine((value) => Object.keys(value).length > 0, 'At least one field is required');
export type UpdateCourseInput = z.infer<typeof updateCourseSchema>;

export const createSectionSchema = z.object({
  courseId: z.string().uuid(),
  academicSessionId: z.string().uuid().optional(),
  branchId: z.string().uuid().optional().nullable(),
  name: z.string().trim().min(1).max(120),
  capacity: z.number().int().min(1).max(10000).optional().nullable(),
});
export type CreateSectionInput = z.infer<typeof createSectionSchema>;

export const updateSectionSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    branchId: z.string().uuid().optional().nullable(),
    capacity: z.number().int().min(1).max(10000).optional().nullable(),
  })
  .refine((value) => Object.keys(value).length > 0, 'At least one field is required');
export type UpdateSectionInput = z.infer<typeof updateSectionSchema>;

export const addSectionStaffSchema = z
  .object({
    userId: z.string().uuid().optional(),
    email: z.string().trim().email().optional(),
    phone: z.string().trim().min(5).max(32).optional(),
    role: z.enum(['teacher', 'ta']),
  })
  .refine((value) => value.userId || value.email || value.phone, 'Provide userId, email or phone');
export type AddSectionStaffInput = z.infer<typeof addSectionStaffSchema>;

export const addEnrollmentSchema = z
  .object({
    studentUserId: z.string().uuid().optional(),
    email: z.string().trim().email().optional(),
    phone: z.string().trim().min(5).max(32).optional(),
    rollNumber: z.string().trim().min(1).max(64).optional(),
    status: z.enum(['active', 'withdrawn', 'completed']).optional(),
  })
  .refine(
    (value) => value.studentUserId || value.email || value.phone,
    'Provide studentUserId, email or phone',
  );
export type AddEnrollmentInput = z.infer<typeof addEnrollmentSchema>;

export const updateEnrollmentSchema = z
  .object({
    rollNumber: z.string().trim().min(1).max(64).optional().nullable(),
    status: z.enum(['active', 'withdrawn', 'completed']).optional(),
  })
  .refine((value) => Object.keys(value).length > 0, 'At least one field is required');
export type UpdateEnrollmentInput = z.infer<typeof updateEnrollmentSchema>;

export const upsertCalendarDaySchema = z.object({
  day: dateString,
  kind: z.enum(['holiday', 'exam_week', 'working_day']),
  note: z.string().trim().max(500).optional().nullable(),
});
export type UpsertCalendarDayInput = z.infer<typeof upsertCalendarDaySchema>;

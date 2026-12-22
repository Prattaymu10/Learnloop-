import { z } from 'zod';

export const slugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(3, 'Slug must be at least 3 characters')
  .max(48, 'Slug must be at most 48 characters')
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Slug may contain lowercase letters, digits and single hyphens');

export const timezoneSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine((value) => {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: value });
      return true;
    } catch {
      return false;
    }
  }, 'timezone must be a valid IANA timezone, e.g. Asia/Dhaka');

const branchCodeSchema = z
  .string()
  .trim()
  .min(1, 'Branch code is required')
  .max(24)
  .regex(/^[A-Za-z0-9_-]+$/, 'Branch code may contain letters, digits, hyphens and underscores')
  .transform((value) => value.toUpperCase());

export const createInstitutionSchema = z.object({
  name: z.string().trim().min(2, 'Name is required').max(120),
  slug: slugSchema.optional(),
  timezone: timezoneSchema.default('Asia/Dhaka'),
  branchName: z.string().trim().min(1).max(120).optional(),
  branchCode: branchCodeSchema.optional(),
});

export const updateInstitutionSchema = z
  .object({
    name: z.string().trim().min(2).max(120).optional(),
    timezone: timezoneSchema.optional(),
    requireAdmin2fa: z.boolean().optional(),
  })
  .refine((input) => Object.values(input).some((value) => value !== undefined), {
    message: 'At least one field must be provided',
  });

export const createBranchSchema = z.object({
  name: z.string().trim().min(1, 'Branch name is required').max(120),
  code: branchCodeSchema,
});

export type CreateInstitutionInput = z.infer<typeof createInstitutionSchema>;
export type UpdateInstitutionInput = z.infer<typeof updateInstitutionSchema>;
export type CreateBranchInput = z.infer<typeof createBranchSchema>;

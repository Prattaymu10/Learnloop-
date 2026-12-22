import { z } from 'zod';
import { phoneSchema } from '../auth/auth.schemas';

export const createLinkCodeSchema = z.object({
  /** Staff may generate a code for a student; students omit it to use their own account. */
  studentUserId: z.string().uuid().optional(),
  expiresInHours: z.coerce.number().int().min(1).max(720).default(168),
});

export const redeemLinkCodeSchema = z.object({
  code: z.string().trim().min(6, 'Enter the link code').max(32),
});

export const createGuardianInviteSchema = z.object({
  studentUserId: z.string().uuid(),
  guardianPhone: phoneSchema,
});

export const acceptGuardianInviteSchema = z.object({
  guardianPhone: phoneSchema,
  code: z.string().trim().regex(/^\d{6}$/, 'Code must be 6 digits'),
});

export type CreateLinkCodeInput = z.infer<typeof createLinkCodeSchema>;
export type CreateGuardianInviteInput = z.infer<typeof createGuardianInviteSchema>;
export type AcceptGuardianInviteInput = z.infer<typeof acceptGuardianInviteSchema>;

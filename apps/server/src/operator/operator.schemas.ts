import { z } from 'zod';

export const impersonateSchema = z.object({
  /** Institution-scoped user to act as. */
  userId: z.string().uuid('userId must be a UUID'),
  institutionId: z.string().uuid('institutionId must be a UUID'),
  /** Audit justification (support ticket, incident, etc.). */
  reason: z
    .string()
    .trim()
    .min(3, 'reason must be at least 3 characters')
    .max(500, 'reason must be at most 500 characters'),
});

export const endImpersonationSchema = z.object({
  /**
   * Required only when ending a session with the platform admin's own token.
   * When called with the impersonation token, the session id comes from the token.
   */
  sessionId: z.string().uuid('sessionId must be a UUID').optional(),
  institutionId: z.string().uuid('institutionId must be a UUID').optional(),
});

export type ImpersonateInput = z.infer<typeof impersonateSchema>;
export type EndImpersonationInput = z.infer<typeof endImpersonationSchema>;

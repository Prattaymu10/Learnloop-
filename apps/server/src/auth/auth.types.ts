import { isMinorDateOfBirth, requiresGuardianConsent } from '../privacy/age';

/** Client metadata captured with a session (stored with refresh tokens). */
export interface ClientMeta {
  ip?: string;
  userAgent?: string;
}

/** Row returned by auth_find_user_by_email / auth_find_user_by_phone. */
export interface AuthUserRecord {
  id: string;
  email: string | null;
  phone: string | null;
  fullName: string;
  passwordHash: string | null;
  dateOfBirth: string | null;
  guardianConsentAt: Date | null;
  isPlatformAdmin: boolean;
  createdAt: Date;
}

export interface PublicUser {
  id: string;
  fullName: string;
  email: string | null;
  phone: string | null;
  /** YYYY-MM-DD calendar date; null for accounts created via Google until completed. */
  dateOfBirth: string | null;
  guardianConsentAt: Date | null;
  isMinor: boolean;
  /** True when the user is under 18 and guardian_consent_at is still missing. */
  guardianConsentRequired: boolean;
  profileComplete: boolean;
}

export function toPublicUser(
  user: {
    id: string;
    fullName: string;
    email: string | null;
    phone: string | null;
    dateOfBirth?: string | null;
    guardianConsentAt?: Date | null;
  },
  now: Date = new Date(),
): PublicUser {
  const dateOfBirth = user.dateOfBirth ?? null;
  const guardianConsentAt = user.guardianConsentAt ?? null;
  return {
    id: user.id,
    fullName: user.fullName,
    email: user.email,
    phone: user.phone,
    dateOfBirth,
    guardianConsentAt,
    isMinor: isMinorDateOfBirth(dateOfBirth, now),
    guardianConsentRequired: requiresGuardianConsent(dateOfBirth, guardianConsentAt, now),
    profileComplete: Boolean(dateOfBirth),
  };
}

function parseDateOfBirth(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value.slice(0, 10);
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

function parseNullableDate(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value;
  const parsed = new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export function mapAuthUserRow(row: Record<string, unknown>): AuthUserRecord {
  return {
    id: String(row.id),
    email: row.email === null || row.email === undefined ? null : String(row.email),
    phone: row.phone === null || row.phone === undefined ? null : String(row.phone),
    fullName: String(row.full_name),
    passwordHash:
      row.password_hash === null || row.password_hash === undefined
        ? null
        : String(row.password_hash),
    dateOfBirth: parseDateOfBirth(row.date_of_birth),
    guardianConsentAt: parseNullableDate(row.guardian_consent_at),
    isPlatformAdmin: Boolean(row.is_platform_admin),
    createdAt: row.created_at instanceof Date ? row.created_at : new Date(String(row.created_at)),
  };
}

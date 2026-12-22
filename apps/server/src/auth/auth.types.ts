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
  isPlatformAdmin: boolean;
  createdAt: Date;
}

export interface PublicUser {
  id: string;
  fullName: string;
  email: string | null;
  phone: string | null;
}

export function toPublicUser(user: {
  id: string;
  fullName: string;
  email: string | null;
  phone: string | null;
}): PublicUser {
  return {
    id: user.id,
    fullName: user.fullName,
    email: user.email,
    phone: user.phone,
  };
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
    isPlatformAdmin: Boolean(row.is_platform_admin),
    createdAt: row.created_at instanceof Date ? row.created_at : new Date(String(row.created_at)),
  };
}

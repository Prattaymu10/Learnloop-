import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  impersonationSessions,
  institutions,
  memberships,
  rolePermissions,
  roles,
  users,
} from '@learnloop/db';
import { and, eq, sql } from 'drizzle-orm';
import { DatabaseService } from '../database/database.service';
import { requiresGuardianConsent } from '../privacy/age';
import { RateLimitService } from '../redis/rate-limit.service';
import type {
  LoginInput,
  OtpVerifyInput,
  SignupInput,
  TwoFactorVerifyInput,
  UpdateProfileInput,
} from './auth.schemas';
import {
  mapAuthUserRow,
  toPublicUser,
  type AuthUserRecord,
  type ClientMeta,
  type PublicUser,
} from './auth.types';
import type { GoogleProfile } from './google-oidc.service';
import { OtpService, type OtpRequestResult } from './otp.service';
import { PasswordService } from './password.service';
import { RefreshTokenService } from './refresh-token.service';
import { ACCESS_TOKEN_TTL_SECONDS, TokenService, type TokenClaims } from './token.service';
import { TotpService } from './totp.service';

/** Roles that an institution can require TOTP 2FA for (FR-1.3). */
export const ADMIN_2FA_ROLES = new Set(['owner', 'admin', 'accountant']);

/** FR-1.3: Google login is offered to staff and students, not parents/guardians. */
export const GOOGLE_LOGIN_ROLE_KEYS = new Set([
  'owner',
  'admin',
  'accountant',
  'teacher',
  'ta',
  'student',
]);

/**
 * Decides whether an account may sign in with Google given its active
 * institution roles. Accounts with no active membership yet (new or pending)
 * are allowed; an account that only holds parent memberships must use phone
 * OTP / guardian linking instead.
 */
export function googleLoginAllowedForRoles(activeRoles: string[]): boolean {
  if (activeRoles.length === 0) return true;
  return activeRoles.some((role) => GOOGLE_LOGIN_ROLE_KEYS.has(role));
}

export interface InstitutionSummary {
  id: string;
  name: string;
  slug: string;
  timezone: string;
  plan: string;
  requireAdmin2fa: boolean;
}

export interface SessionInstitution {
  id: string;
  name: string;
  slug: string;
  role: string;
}

export interface SessionResult {
  accessToken: string;
  tokenType: 'Bearer';
  expiresIn: number;
  user: PublicUser;
  refreshToken: string;
  refreshExpiresAt: Date;
  institution?: SessionInstitution | null;
}

export interface SwitchInstitutionResult {
  accessToken: string;
  tokenType: 'Bearer';
  expiresIn: number;
  institution: InstitutionSummary;
  role: string;
  scopes: Record<string, string>;
}

export interface MyInstitution {
  id: string;
  name: string;
  slug: string;
  timezone: string;
  plan: string;
  requireAdmin2fa: boolean;
  role: string;
  status: string;
  branchScope: string[] | null;
}

interface InstitutionContext {
  institution: InstitutionSummary;
  role: string;
  scopes: Record<string, string>;
}

export type AuthOutcome =
  | SessionResult
  | { twoFactorRequired: true; challengeToken: string };

function pgErrorCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current && typeof current === 'object'; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string') return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

function isUniqueViolation(error: unknown): boolean {
  return pgErrorCode(error) === '23505';
}

function guardianConsentUnprocessable(): UnprocessableEntityException {
  return new UnprocessableEntityException({
    title: 'Guardian consent required',
    detail:
      'Users under 18 need a parent or guardian to provide consent (guardianConsent: true) before the account can be created.',
    code: 'guardian_consent_required',
  });
}

function guardianConsentForbidden(): ForbiddenException {
  return new ForbiddenException({
    title: 'Forbidden',
    detail:
      'This account belongs to a user under 18 and a parent or guardian must provide consent before it can be used.',
    code: 'guardian_consent_required',
  });
}

@Injectable()
export class AuthService {
  constructor(
    private readonly db: DatabaseService,
    private readonly passwords: PasswordService,
    private readonly tokens: TokenService,
    private readonly refreshTokens: RefreshTokenService,
    private readonly totp: TotpService,
    private readonly otp: OtpService,
    private readonly rateLimit: RateLimitService,
  ) {}

  // --- Signup / login -----------------------------------------------------------

  async signup(input: SignupInput, meta: ClientMeta): Promise<SessionResult> {
    if (await this.findByEmail(input.email)) {
      throw new ConflictException('An account with this email already exists');
    }
    if (input.phone && (await this.findByPhone(input.phone))) {
      throw new ConflictException('An account with this phone number already exists');
    }

    const now = new Date();
    const needsConsent = requiresGuardianConsent(input.dateOfBirth, null, now);
    if (needsConsent && input.guardianConsent !== true) {
      throw guardianConsentUnprocessable();
    }
    const guardianConsentAt = needsConsent ? now : null;

    const passwordHash = await this.passwords.hash(input.password);
    const id = randomUUID();
    try {
      await this.db.withUser(id, (tx) =>
        tx.insert(users).values({
          id,
          email: input.email,
          phone: input.phone ?? null,
          passwordHash,
          fullName: input.fullName,
          dateOfBirth: input.dateOfBirth,
          guardianConsentAt,
        }),
      );
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException('An account with this email or phone number already exists');
      }
      throw error;
    }

    return this.issueSession(
      {
        id,
        email: input.email,
        phone: input.phone ?? null,
        fullName: input.fullName,
        passwordHash,
        dateOfBirth: input.dateOfBirth,
        guardianConsentAt,
        isPlatformAdmin: false,
        createdAt: now,
      },
      meta,
    );
  }

  async login(input: LoginInput, meta: ClientMeta): Promise<AuthOutcome> {
    await this.rateLimit.assertPolicy('loginPerIp', meta.ip ?? 'unknown');
    await this.rateLimit.assertPolicy('loginPerEmail', input.email);

    const user = await this.findByEmail(input.email);
    // Always run one Argon2 verification so timing does not reveal account existence.
    const valid = await this.passwords.verify(user?.passwordHash ?? null, input.password);
    if (!user || !valid) {
      throw new UnauthorizedException('Invalid email or password');
    }
    return this.completePrimaryAuth(user, meta);
  }

  async verifyTwoFactor(input: TwoFactorVerifyInput, meta: ClientMeta): Promise<SessionResult> {
    const userId = this.tokens.verifyTwoFactorChallenge(input.challengeToken);
    await this.rateLimit.assertPolicy('twoFactorPerChallenge', userId);

    const user = await this.findUserById(userId);
    if (!user) throw new UnauthorizedException('Invalid or expired two-factor challenge');
    const valid = await this.totp.verifyForUser(userId, input.code);
    if (!valid) throw new UnauthorizedException('Invalid authenticator code');
    this.assertGuardianConsentForSession(user);
    return this.issueSession(user, meta);
  }

  // --- Phone OTP signup / login (FR-1.1) -------------------------------------------

  requestOtp(phone: string, meta: ClientMeta): Promise<OtpRequestResult> {
    return this.otp.request(phone, meta.ip, 'login');
  }

  async verifyOtp(input: OtpVerifyInput, meta: ClientMeta): Promise<AuthOutcome> {
    await this.otp.verify(input.phone, input.code, meta.ip, 'login');

    let user = await this.findByPhone(input.phone);
    if (!user) {
      if (!input.fullName) {
        throw new BadRequestException(
          'fullName is required to create a new account; request a new code and include fullName',
        );
      }
      if (!input.dateOfBirth) {
        throw new BadRequestException(
          'dateOfBirth (YYYY-MM-DD) is required to create a new account; request a new code and include fullName and dateOfBirth',
        );
      }
      const now = new Date();
      const needsConsent = requiresGuardianConsent(input.dateOfBirth, null, now);
      if (needsConsent && input.guardianConsent !== true) {
        throw guardianConsentUnprocessable();
      }
      const guardianConsentAt = needsConsent ? now : null;
      const id = randomUUID();
      try {
        await this.db.withUser(id, (tx) =>
          tx.insert(users).values({
            id,
            phone: input.phone,
            fullName: input.fullName as string,
            dateOfBirth: input.dateOfBirth as string,
            guardianConsentAt,
          }),
        );
        user = {
          id,
          email: null,
          phone: input.phone,
          fullName: input.fullName,
          passwordHash: null,
          dateOfBirth: input.dateOfBirth,
          guardianConsentAt,
          isPlatformAdmin: false,
          createdAt: now,
        };
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
        user = await this.findByPhone(input.phone);
        if (!user) throw new ConflictException('Could not create the account; please retry');
      }
    }
    return this.completePrimaryAuth(user, meta);
  }

  // --- Google OIDC (FR-1.3) --------------------------------------------------------

  async loginWithGoogle(profile: GoogleProfile, meta: ClientMeta): Promise<AuthOutcome> {
    if (!profile.emailVerified) {
      throw new UnauthorizedException('Google account email is not verified');
    }
    let user = await this.findByEmail(profile.email);
    if (user) {
      const memberships = await this.listMyInstitutions(user.id);
      const activeRoles = memberships
        .filter((membership) => membership.status === 'active')
        .map((membership) => membership.role);
      if (!googleLoginAllowedForRoles(activeRoles)) {
        throw new ForbiddenException({
          title: 'Forbidden',
          detail:
            'Google sign-in is available to staff and students. Parents/guardians should sign in with their phone number.',
          code: 'google_role_not_allowed',
        });
      }
    }
    if (!user) {
      const id = randomUUID();
      try {
        await this.db.withUser(id, (tx) =>
          tx.insert(users).values({ id, email: profile.email, fullName: profile.name }),
        );
        user = {
          id,
          email: profile.email,
          phone: null,
          fullName: profile.name,
          passwordHash: null,
          // Google does not provide date_of_birth; the user completes the
          // profile via PATCH /auth/me, which enforces guardian consent for minors.
          dateOfBirth: null,
          guardianConsentAt: null,
          isPlatformAdmin: false,
          createdAt: new Date(),
        };
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
        user = await this.findByEmail(profile.email);
        if (!user) throw new ConflictException('Could not create the account; please retry');
      }
    }
    return this.completePrimaryAuth(user, meta);
  }

  // --- Sessions / refresh / logout ---------------------------------------------------

  async refresh(rawToken: string | undefined, meta: ClientMeta): Promise<SessionResult> {
    if (!rawToken) throw new UnauthorizedException('Missing refresh token');
    const rotated = await this.refreshTokens.rotate(rawToken, meta);
    if (rotated.status !== 'ok') {
      throw new UnauthorizedException(
        rotated.status === 'reuse'
          ? 'Refresh token reuse detected; please sign in again'
          : 'Invalid or expired refresh token',
      );
    }

    const user = await this.findUserById(rotated.userId);
    if (!user) {
      await this.refreshTokens.revokeFamily(rotated.token);
      throw new UnauthorizedException('Account no longer exists');
    }
    this.assertGuardianConsentForSession(user);

    // Re-evaluate the active institution on every refresh: if the membership was
    // removed or a mandatory-2FA policy now applies, fall back to an unscoped token
    // instead of carrying stale institution privileges (FR-1.3, FR-1.4).
    let context: InstitutionContext | null = null;
    if (rotated.activeInstitutionId) {
      try {
        context = await this.loadInstitutionContext(user.id, rotated.activeInstitutionId);
      } catch {
        context = null;
      }
    }

    return {
      accessToken: this.tokens.signAccessToken({
        userId: user.id,
        institutionId: context?.institution.id,
        role: context?.role,
        scopes: context?.scopes,
      }),
      tokenType: 'Bearer',
      expiresIn: ACCESS_TOKEN_TTL_SECONDS,
      user: toPublicUser(user),
      refreshToken: rotated.token,
      refreshExpiresAt: rotated.expiresAt,
      institution: context
        ? {
            id: context.institution.id,
            name: context.institution.name,
            slug: context.institution.slug,
            role: context.role,
          }
        : null,
    };
  }

  async logout(rawToken: string | undefined): Promise<void> {
    if (rawToken) {
      await this.refreshTokens.revokeFamily(rawToken);
    }
  }

  // --- Institution switching (FR-1.4) --------------------------------------------------

  /**
   * Issues a new access token carrying `inst`, `role` and resolved `scopes` for
   * the requested institution. When the refresh cookie is present the active
   * institution is persisted on the refresh token so rotation keeps the claim.
   */
  async switchInstitution(
    userId: string,
    institutionId: string,
    rawRefreshToken?: string,
  ): Promise<SwitchInstitutionResult> {
    const user = await this.findUserById(userId);
    if (!user) throw new UnauthorizedException('Account no longer exists');
    this.assertGuardianConsentForSession(user);

    const context = await this.loadInstitutionContext(user.id, institutionId, true);
    if (!context) {
      throw new ForbiddenException({
        title: 'Forbidden',
        detail: 'You do not have an active membership in this institution.',
        code: 'not_a_member',
      });
    }
    if (rawRefreshToken) {
      await this.refreshTokens.setActiveInstitution(rawRefreshToken, userId, institutionId);
    }
    const accessToken = this.tokens.signAccessToken({
      userId: user.id,
      institutionId: context.institution.id,
      role: context.role,
      scopes: context.scopes,
    });
    return {
      accessToken,
      tokenType: 'Bearer',
      expiresIn: ACCESS_TOKEN_TTL_SECONDS,
      institution: context.institution,
      role: context.role,
      scopes: context.scopes,
    };
  }

  async listMyInstitutions(userId: string): Promise<MyInstitution[]> {
    const result = await this.db.withContext(undefined, userId, (tx) =>
      tx.execute(sql`select * from auth_list_my_institutions()`),
    );
    return result.rows.map((row) => ({
      id: String(row.institution_id),
      name: String(row.institution_name),
      slug: String(row.institution_slug),
      timezone: String(row.institution_timezone),
      plan: String(row.institution_plan),
      requireAdmin2fa: Boolean(row.require_admin_2fa),
      role: String(row.role_key),
      status: String(row.membership_status),
      branchScope: Array.isArray(row.branch_scope) ? (row.branch_scope as string[]) : null,
    }));
  }

  /**
   * Resolves active membership, role, permission scopes and the mandatory-2FA
   * policy. When `strictPolicy` is true a violated 2FA policy throws 403 with
   * code `two_factor_required`; on refresh it returns null (unscoped token).
   */
  private async loadInstitutionContext(
    userId: string,
    institutionId: string,
    strictPolicy = false,
  ): Promise<InstitutionContext | null> {
    const loaded = await this.db.withContext(institutionId, userId, async (tx) => {
      const rows = await tx
        .select({
          membershipId: memberships.id,
          membershipStatus: memberships.status,
          roleId: memberships.roleId,
          roleKey: roles.key,
          institutionId: institutions.id,
          institutionName: institutions.name,
          institutionSlug: institutions.slug,
          institutionTimezone: institutions.timezone,
          institutionPlan: institutions.plan,
          requireAdmin2fa: institutions.requireAdmin2fa,
        })
        .from(memberships)
        .innerJoin(roles, eq(roles.id, memberships.roleId))
        .innerJoin(institutions, eq(institutions.id, memberships.institutionId))
        .where(
          and(eq(memberships.institutionId, institutionId), eq(memberships.userId, userId)),
        )
        .limit(1);
      const row = rows[0];
      if (!row) return null;
      if (row.membershipStatus !== 'active') {
        return { inactive: true as const };
      }
      const grants = await tx
        .select({
          permissionKey: rolePermissions.permissionKey,
          scope: rolePermissions.scope,
        })
        .from(rolePermissions)
        .where(eq(rolePermissions.roleId, row.roleId));
      const scopes: Record<string, string> = {};
      for (const grant of grants) scopes[grant.permissionKey] = grant.scope;
      return {
        institution: {
          id: row.institutionId,
          name: row.institutionName,
          slug: row.institutionSlug,
          timezone: row.institutionTimezone,
          plan: row.institutionPlan,
          requireAdmin2fa: row.requireAdmin2fa,
        },
        role: row.roleKey,
        scopes,
      };
    });

    if (!loaded) {
      if (strictPolicy) {
        throw new ForbiddenException({
          title: 'Forbidden',
          detail: 'You do not have an active membership in this institution.',
          code: 'not_a_member',
        });
      }
      return null;
    }
    if ('inactive' in loaded) {
      if (strictPolicy) {
        throw new ForbiddenException({
          title: 'Forbidden',
          detail: 'Your membership in this institution is not active.',
          code: 'membership_inactive',
        });
      }
      return null;
    }

    if (
      loaded.institution.requireAdmin2fa &&
      ADMIN_2FA_ROLES.has(loaded.role) &&
      !(await this.totp.isEnabled(userId))
    ) {
      if (strictPolicy) {
        throw new ForbiddenException({
          title: 'Forbidden',
          detail:
            'Two-factor authentication is required for this role in this institution. Enable 2FA and try again.',
          code: 'two_factor_required',
        });
      }
      return null;
    }
    return loaded;
  }

  // --- Profile & TOTP management (authenticated) ---------------------------------------

  async getMe(
    userId: string,
    claims: TokenClaims,
  ): Promise<{
    user: PublicUser;
    twoFactorEnabled: boolean;
    platformAdmin: boolean;
    claims: {
      institutionId: string | null;
      role: string | null;
      scopes: Record<string, string>;
      impersonator: { sub: string } | null;
      impersonationSessionId: string | null;
    };
    impersonation: {
      sessionId: string;
      reason: string | null;
      startedAt: Date | null;
      expiresAt: Date | null;
      impersonator: { id: string; fullName: string | null; email: string | null };
    } | null;
  }> {
    const user = await this.findUserById(userId);
    if (!user) throw new UnauthorizedException('Account no longer exists');

    let impersonation: {
      sessionId: string;
      reason: string | null;
      startedAt: Date | null;
      expiresAt: Date | null;
      impersonator: { id: string; fullName: string | null; email: string | null };
    } | null = null;

    if (claims.impersonator && claims.impersonationSessionId) {
      const admin = await this.findUserById(claims.impersonator.sub);
      const sessionRows = claims.inst
        ? await this.db.withContext(claims.inst, claims.impersonator.sub, (tx) =>
            tx
              .select({
                reason: impersonationSessions.reason,
                startedAt: impersonationSessions.startedAt,
                expiresAt: impersonationSessions.expiresAt,
              })
              .from(impersonationSessions)
              .where(eq(impersonationSessions.id, claims.impersonationSessionId as string))
              .limit(1),
          )
        : [];
      const session = sessionRows[0];
      impersonation = {
        sessionId: claims.impersonationSessionId,
        reason: session?.reason ?? null,
        startedAt: session?.startedAt ?? null,
        expiresAt: session?.expiresAt ?? null,
        impersonator: {
          id: claims.impersonator.sub,
          fullName: admin?.fullName ?? null,
          email: admin?.email ?? null,
        },
      };
    }

    return {
      user: toPublicUser(user),
      twoFactorEnabled: await this.totp.isEnabled(userId),
      platformAdmin: user.isPlatformAdmin,
      claims: {
        institutionId: claims.inst ?? null,
        role: claims.role ?? null,
        scopes: claims.scopes,
        impersonator: claims.impersonator ?? null,
        impersonationSessionId: claims.impersonationSessionId ?? null,
      },
      impersonation,
    };
  }

  /**
   * Self-service profile completion (FR-1.13): records date_of_birth for
   * accounts that do not have one yet (e.g. Google signups) and captures
   * guardian consent for under-18s. Refuses to make a minor minor-without-
   * consent reachable.
   */
  async updateProfile(
    userId: string,
    input: UpdateProfileInput,
  ): Promise<{ user: PublicUser; profileComplete: boolean }> {
    const user = await this.findUserById(userId);
    if (!user) throw new UnauthorizedException('Account no longer exists');
    const now = new Date();
    const dateOfBirth = input.dateOfBirth ?? user.dateOfBirth;
    let guardianConsentAt = user.guardianConsentAt;

    if (requiresGuardianConsent(dateOfBirth, guardianConsentAt, now)) {
      if (input.guardianConsent !== true) {
        throw guardianConsentUnprocessable();
      }
      guardianConsentAt = now;
    }

    const rows = await this.db.withUser(userId, (tx) =>
      tx
        .update(users)
        .set({
          fullName: input.fullName ?? user.fullName,
          dateOfBirth,
          guardianConsentAt,
          updatedAt: now,
        })
        .where(eq(users.id, userId))
        .returning({
          id: users.id,
          email: users.email,
          phone: users.phone,
          fullName: users.fullName,
          passwordHash: users.passwordHash,
          dateOfBirth: users.dateOfBirth,
          guardianConsentAt: users.guardianConsentAt,
          isPlatformAdmin: users.isPlatformAdmin,
          createdAt: users.createdAt,
        }),
    );
    const updated = rows[0];
    if (!updated) throw new UnauthorizedException('Account no longer exists');
    return { user: toPublicUser(updated, now), profileComplete: Boolean(updated.dateOfBirth) };
  }

  async setupTotp(userId: string): Promise<{ secret: string; otpauthUrl: string }> {
    const user = await this.findUserById(userId);
    if (!user) throw new UnauthorizedException('Account no longer exists');
    const label = user.email ?? user.phone ?? user.id;
    return this.totp.setup(userId, label);
  }

  async enableTotp(userId: string, code: string): Promise<{ enabled: true }> {
    await this.totp.enable(userId, code);
    return { enabled: true };
  }

  async disableTotp(
    userId: string,
    code: string,
    password: string | undefined,
  ): Promise<{ enabled: false }> {
    const user = await this.findUserById(userId);
    if (!user) throw new UnauthorizedException('Account no longer exists');
    if (user.passwordHash) {
      if (!password) {
        throw new BadRequestException('Password is required to disable two-factor authentication');
      }
      const valid = await this.passwords.verify(user.passwordHash, password);
      if (!valid) throw new UnauthorizedException('Invalid password');
    }
    await this.totp.disable(userId, code);
    return { enabled: false };
  }

  // --- Internals -----------------------------------------------------------------------

  private assertGuardianConsentForSession(user: AuthUserRecord): void {
    if (requiresGuardianConsent(user.dateOfBirth, user.guardianConsentAt)) {
      throw guardianConsentForbidden();
    }
  }

  private async completePrimaryAuth(user: AuthUserRecord, meta: ClientMeta): Promise<AuthOutcome> {
    this.assertGuardianConsentForSession(user);
    if (await this.totp.isEnabled(user.id)) {
      return {
        twoFactorRequired: true,
        challengeToken: this.tokens.signTwoFactorChallenge(user.id),
      };
    }
    return this.issueSession(user, meta);
  }

  private async issueSession(user: AuthUserRecord, meta: ClientMeta): Promise<SessionResult> {
    this.assertGuardianConsentForSession(user);
    const refresh = await this.refreshTokens.issue(user.id, meta);
    const accessToken = this.tokens.signAccessToken({ userId: user.id });
    return {
      accessToken,
      tokenType: 'Bearer',
      expiresIn: ACCESS_TOKEN_TTL_SECONDS,
      user: toPublicUser(user),
      refreshToken: refresh.token,
      refreshExpiresAt: refresh.expiresAt,
    };
  }

  private async findByEmail(email: string): Promise<AuthUserRecord | null> {
    const result = await this.db.transaction((tx) =>
      tx.execute(sql`select * from auth_find_user_by_email(${email})`),
    );
    const row = result.rows[0] as Record<string, unknown> | undefined;
    return row ? mapAuthUserRow(row) : null;
  }

  private async findByPhone(phone: string): Promise<AuthUserRecord | null> {
    const result = await this.db.transaction((tx) =>
      tx.execute(sql`select * from auth_find_user_by_phone(${phone})`),
    );
    const row = result.rows[0] as Record<string, unknown> | undefined;
    return row ? mapAuthUserRow(row) : null;
  }

  private async findUserById(userId: string): Promise<AuthUserRecord | null> {
    const rows = await this.db.withUser(userId, (tx) =>
      tx
        .select({
          id: users.id,
          email: users.email,
          phone: users.phone,
          fullName: users.fullName,
          passwordHash: users.passwordHash,
          dateOfBirth: users.dateOfBirth,
          guardianConsentAt: users.guardianConsentAt,
          isPlatformAdmin: users.isPlatformAdmin,
          createdAt: users.createdAt,
        })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1),
    );
    return rows[0] ?? null;
  }
}

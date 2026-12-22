import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { users } from '@learnloop/db';
import { eq, sql } from 'drizzle-orm';
import { DatabaseService } from '../database/database.service';
import { RateLimitService } from '../redis/rate-limit.service';
import type {
  LoginInput,
  OtpVerifyInput,
  SignupInput,
  TwoFactorVerifyInput,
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

export interface SessionResult {
  accessToken: string;
  tokenType: 'Bearer';
  expiresIn: number;
  user: PublicUser;
  refreshToken: string;
  refreshExpiresAt: Date;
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
          dateOfBirth: input.dateOfBirth ?? null,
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
        isPlatformAdmin: false,
        createdAt: new Date(),
      },
      meta,
    );
  }

  async login(input: LoginInput, meta: ClientMeta): Promise<AuthOutcome> {
    await this.rateLimit.assert(`login:ip:${meta.ip ?? 'unknown'}`, 60, 900);
    await this.rateLimit.assert(`login:email:${input.email}`, 10, 900);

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
    await this.rateLimit.assert(`2fa:challenge:${userId}`, 10, 300);

    const user = await this.findUserById(userId);
    if (!user) throw new UnauthorizedException('Invalid or expired two-factor challenge');
    const valid = await this.totp.verifyForUser(userId, input.code);
    if (!valid) throw new UnauthorizedException('Invalid authenticator code');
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
      const id = randomUUID();
      try {
        await this.db.withUser(id, (tx) =>
          tx.insert(users).values({
            id,
            phone: input.phone,
            fullName: input.fullName as string,
          }),
        );
        user = {
          id,
          email: null,
          phone: input.phone,
          fullName: input.fullName,
          passwordHash: null,
          isPlatformAdmin: false,
          createdAt: new Date(),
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

    return {
      accessToken: this.tokens.signAccessToken({ userId: user.id }),
      tokenType: 'Bearer',
      expiresIn: ACCESS_TOKEN_TTL_SECONDS,
      user: toPublicUser(user),
      refreshToken: rotated.token,
      refreshExpiresAt: rotated.expiresAt,
    };
  }

  async logout(rawToken: string | undefined): Promise<void> {
    if (rawToken) {
      await this.refreshTokens.revokeFamily(rawToken);
    }
  }

  // --- Profile & TOTP management (authenticated) ---------------------------------------

  async getMe(
    userId: string,
    claims: TokenClaims,
  ): Promise<{
    user: PublicUser;
    twoFactorEnabled: boolean;
    claims: {
      institutionId: string | null;
      role: string | null;
      scopes: Record<string, string>;
      impersonator: { sub: string } | null;
    };
  }> {
    const user = await this.findUserById(userId);
    if (!user) throw new UnauthorizedException('Account no longer exists');
    return {
      user: toPublicUser(user),
      twoFactorEnabled: await this.totp.isEnabled(userId),
      claims: {
        institutionId: claims.inst ?? null,
        role: claims.role ?? null,
        scopes: claims.scopes,
        impersonator: claims.impersonator ?? null,
      },
    };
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

  private async completePrimaryAuth(user: AuthUserRecord, meta: ClientMeta): Promise<AuthOutcome> {
    if (await this.totp.isEnabled(user.id)) {
      return {
        twoFactorRequired: true,
        challengeToken: this.tokens.signTwoFactorChallenge(user.id),
      };
    }
    return this.issueSession(user, meta);
  }

  private async issueSession(user: AuthUserRecord, meta: ClientMeta): Promise<SessionResult> {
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

import { randomUUID } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { refreshTokens } from '@learnloop/db';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { CookieOptions } from 'express';
import type { Env } from '../config/env';
import { DatabaseService } from '../database/database.service';
import type { ClientMeta } from './auth.types';
import { TokenService } from './token.service';

export const REFRESH_COOKIE_NAME = 'learnloop_refresh';
export const REFRESH_COOKIE_PATH = '/api/v1/auth';

export interface IssuedRefreshToken {
  token: string;
  expiresAt: Date;
}

export type RotateResult =
  | {
      status: 'ok';
      userId: string;
      token: string;
      expiresAt: Date;
      activeInstitutionId: string | null;
    }
  | { status: 'invalid' | 'expired' | 'reuse' };

/**
 * Rotating refresh tokens in httpOnly cookies with family-based reuse detection
 * (FR-1.2). Only SHA-256 hashes are stored. Rotation and reuse revocation run
 * in the `auth_rotate_refresh_token` SECURITY DEFINER function so the pre-auth
 * lookup stays atomic and race-safe.
 */
@Injectable()
export class RefreshTokenService {
  private readonly logger = new Logger(RefreshTokenService.name);
  private readonly ttlDays: number;
  private readonly secureCookies: boolean;

  constructor(
    private readonly db: DatabaseService,
    private readonly tokens: TokenService,
    config: ConfigService<Env, true>,
  ) {
    this.ttlDays = config.get('REFRESH_TOKEN_TTL_DAYS', { infer: true });
    this.secureCookies = config.get('NODE_ENV', { infer: true }) === 'production';
  }

  /** Starts a new token family (login / signup / OTP / Google). */
  async issue(
    userId: string,
    meta: ClientMeta,
    activeInstitutionId?: string,
  ): Promise<IssuedRefreshToken> {
    const familyId = randomUUID();
    const { token, tokenHash } = this.tokens.generateRefreshToken();
    const expiresAt = new Date(Date.now() + this.ttlDays * 86_400_000);

    await this.db.withUser(userId, async (tx) => {
      await tx.insert(refreshTokens).values({
        userId,
        familyId,
        tokenHash,
        expiresAt,
        activeInstitutionId: activeInstitutionId ?? null,
        userAgent: meta.userAgent?.slice(0, 512) ?? null,
        ip: meta.ip ?? null,
      });
    });

    return { token, expiresAt };
  }

  /**
   * Remembers the active institution on the caller's current refresh token so
   * subsequent refreshes keep the `inst` claim (FR-1.4). Only the token matching
   * the cookie hash, belonging to the user and still unrotated/unrevoked changes.
   */
  async setActiveInstitution(
    rawToken: string,
    userId: string,
    institutionId: string,
  ): Promise<void> {
    await this.db.withUser(userId, (tx) =>
      tx
        .update(refreshTokens)
        .set({ activeInstitutionId: institutionId })
        .where(
          and(
            eq(refreshTokens.tokenHash, this.tokens.hashToken(rawToken)),
            eq(refreshTokens.userId, userId),
            isNull(refreshTokens.revokedAt),
            isNull(refreshTokens.rotatedAt),
          ),
        ),
    );
  }

  async rotate(rawToken: string, meta: ClientMeta): Promise<RotateResult> {
    const { token, tokenHash } = this.tokens.generateRefreshToken();
    const expiresAt = new Date(Date.now() + this.ttlDays * 86_400_000);

    const result = await this.db.transaction(async (tx) => {
      const queryResult = await tx.execute(
        sql`select auth_rotate_refresh_token(
              ${this.tokens.hashToken(rawToken)},
              ${tokenHash},
              ${expiresAt},
              ${meta.userAgent?.slice(0, 512) ?? null},
              ${meta.ip ?? null}
            ) as result`,
      );
      const raw = (queryResult.rows[0] as { result?: unknown } | undefined)?.result;
      if (typeof raw === 'string') {
        try {
          return JSON.parse(raw) as Record<string, unknown>;
        } catch {
          return {};
        }
      }
      return (raw as Record<string, unknown> | undefined) ?? {};
    });

    const status = result.status;
    if (status === 'ok' && typeof result.user_id === 'string') {
      return {
        status: 'ok',
        userId: result.user_id,
        token,
        expiresAt,
        activeInstitutionId:
          typeof result.active_institution_id === 'string'
            ? result.active_institution_id
            : null,
      };
    }
    if (status === 'reuse') {
      this.logger.warn('Refresh token reuse detected; token family revoked');
      return { status: 'reuse' };
    }
    if (status === 'expired') return { status: 'expired' };
    return { status: 'invalid' };
  }

  async revokeFamily(rawToken: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.execute(
        sql`select auth_revoke_refresh_family(${this.tokens.hashToken(rawToken)})`,
      );
    });
  }

  get cookieName(): string {
    return REFRESH_COOKIE_NAME;
  }

  private baseCookieOptions(): CookieOptions {
    return {
      httpOnly: true,
      secure: this.secureCookies,
      sameSite: 'strict',
      path: REFRESH_COOKIE_PATH,
    };
  }

  cookieOptions(expiresAt: Date): CookieOptions {
    return {
      ...this.baseCookieOptions(),
      expires: expiresAt,
    };
  }

  clearCookieOptions(): CookieOptions {
    return this.baseCookieOptions();
  }
}

import { randomBytes } from 'node:crypto';
import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import jwt from 'jsonwebtoken';
import type { Env } from '../config/env';
import { CryptoService } from './crypto.service';

export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;
export const TWO_FACTOR_CHALLENGE_TTL_SECONDS = 5 * 60;
/** FR-1.11: impersonation tokens are hard-capped at 30 minutes. */
export const IMPERSONATION_TTL_SECONDS = 30 * 60;

const ISSUER = 'learnloop';
const ACCESS_AUDIENCE = 'learnloop-api';
const TWO_FACTOR_AUDIENCE = 'learnloop-2fa';

/** Claims carried by an access JWT (FR-1.2, FR-1.4, FR-1.11). */
export interface TokenClaims {
  sub: string;
  inst?: string;
  role?: string;
  scopes: Record<string, string>;
  impersonator?: { sub: string };
  /** Server-side impersonation session id bound to an impersonation token. */
  impersonationSessionId?: string;
}

export interface AccessTokenInput {
  userId: string;
  institutionId?: string;
  role?: string;
  scopes?: Record<string, string>;
  impersonator?: { sub: string };
  impersonationSessionId?: string;
  /** Override token lifetime (impersonation uses the 30-minute cap). */
  expiresInSeconds?: number;
}

@Injectable()
export class TokenService {
  private readonly accessSecret: string;

  constructor(
    config: ConfigService<Env, true>,
    private readonly crypto: CryptoService,
  ) {
    this.accessSecret = config.get('JWT_ACCESS_SECRET', { infer: true });
  }

  signAccessToken(input: AccessTokenInput): string {
    const payload: Record<string, unknown> = {
      sub: input.userId,
      typ: 'access',
      scopes: input.scopes ?? {},
    };
    if (input.institutionId) payload.inst = input.institutionId;
    if (input.role) payload.role = input.role;
    if (input.impersonator) payload.impersonator = input.impersonator;
    if (input.impersonationSessionId) payload.isid = input.impersonationSessionId;

    const expiresIn = input.expiresInSeconds ?? ACCESS_TOKEN_TTL_SECONDS;
    return jwt.sign(payload, this.accessSecret, {
      algorithm: 'HS256',
      expiresIn,
      issuer: ISSUER,
      audience: ACCESS_AUDIENCE,
    });
  }

  verifyAccessToken(token: string): TokenClaims {
    try {
      const decoded = jwt.verify(token, this.accessSecret, {
        algorithms: ['HS256'],
        issuer: ISSUER,
        audience: ACCESS_AUDIENCE,
      });
      if (typeof decoded === 'string' || decoded.typ !== 'access' || typeof decoded.sub !== 'string') {
        throw new Error('Unexpected token shape');
      }
      const scopes =
        decoded.scopes && typeof decoded.scopes === 'object' && !Array.isArray(decoded.scopes)
          ? (decoded.scopes as Record<string, string>)
          : {};
      const impersonatorRaw = decoded.impersonator as { sub?: unknown } | undefined;
      return {
        sub: decoded.sub,
        ...(typeof decoded.inst === 'string' ? { inst: decoded.inst } : {}),
        ...(typeof decoded.role === 'string' ? { role: decoded.role } : {}),
        scopes,
        ...(impersonatorRaw && typeof impersonatorRaw.sub === 'string'
          ? { impersonator: { sub: impersonatorRaw.sub } }
          : {}),
        ...(typeof decoded.isid === 'string'
          ? { impersonationSessionId: decoded.isid }
          : {}),
      };
    } catch {
      throw new UnauthorizedException('Invalid or expired access token');
    }
  }

  /** Short-lived proof that the password/OTP step succeeded, awaiting TOTP. */
  signTwoFactorChallenge(userId: string): string {
    return jwt.sign({ sub: userId, typ: '2fa_challenge' }, this.accessSecret, {
      algorithm: 'HS256',
      expiresIn: TWO_FACTOR_CHALLENGE_TTL_SECONDS,
      issuer: ISSUER,
      audience: TWO_FACTOR_AUDIENCE,
    });
  }

  verifyTwoFactorChallenge(token: string): string {
    try {
      const decoded = jwt.verify(token, this.accessSecret, {
        algorithms: ['HS256'],
        issuer: ISSUER,
        audience: TWO_FACTOR_AUDIENCE,
      });
      if (typeof decoded === 'string' || decoded.typ !== '2fa_challenge' || typeof decoded.sub !== 'string') {
        throw new Error('Unexpected token shape');
      }
      return decoded.sub;
    } catch {
      throw new UnauthorizedException('Invalid or expired two-factor challenge');
    }
  }

  generateRefreshToken(): { token: string; tokenHash: string } {
    const token = randomBytes(32).toString('base64url');
    return { token, tokenHash: this.crypto.sha256Hex(token) };
  }

  hashToken(token: string): string {
    return this.crypto.sha256Hex(token);
  }
}

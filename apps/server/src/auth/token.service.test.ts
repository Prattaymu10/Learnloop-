import { randomBytes } from 'node:crypto';
import type { ConfigService } from '@nestjs/config';
import jwt from 'jsonwebtoken';
import { describe, expect, it } from 'vitest';
import type { Env } from '../config/env';
import { CryptoService } from './crypto.service';
import { ACCESS_TOKEN_TTL_SECONDS, TokenService } from './token.service';

const ACCESS_SECRET = 'test-access-secret-that-is-at-least-32-chars';
const OTP_SECRET = 'test-otp-secret-that-is-at-least-32-chars';

function makeTokens(accessSecret = ACCESS_SECRET): TokenService {
  const values: Record<string, string> = {
    JWT_ACCESS_SECRET: accessSecret,
    ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    OTP_HASH_SECRET: OTP_SECRET,
  };
  const config = {
    get: (key: string) => values[key],
  } as unknown as ConfigService<Env, true>;
  return new TokenService(config, new CryptoService(config));
}

describe('TokenService', () => {
  it('signs and verifies a 15-minute access token with the expected claims', () => {
    const tokens = makeTokens();
    const token = tokens.signAccessToken({
      userId: '11111111-1111-4111-8111-111111111111',
      institutionId: '22222222-2222-4222-8222-222222222222',
      role: 'teacher',
      scopes: { 'submission:grade': 'own_sections' },
    });

    const claims = tokens.verifyAccessToken(token);
    expect(claims).toEqual({
      sub: '11111111-1111-4111-8111-111111111111',
      inst: '22222222-2222-4222-8222-222222222222',
      role: 'teacher',
      scopes: { 'submission:grade': 'own_sections' },
    });

    const decoded = jwt.decode(token) as { typ: string; iat: number; exp: number; iss: string; aud: string };
    expect(decoded.typ).toBe('access');
    expect(decoded.exp - decoded.iat).toBe(ACCESS_TOKEN_TTL_SECONDS);
    expect(ACCESS_TOKEN_TTL_SECONDS).toBe(900);
    expect(decoded.iss).toBe('learnloop');
    expect(decoded.aud).toBe('learnloop-api');
  });

  it('omits optional institution claims and preserves the impersonator claim', () => {
    const tokens = makeTokens();
    const plain = tokens.verifyAccessToken(tokens.signAccessToken({ userId: 'u1' }));
    expect(plain).toEqual({ sub: 'u1', scopes: {} });

    const impersonated = tokens.verifyAccessToken(
      tokens.signAccessToken({ userId: 'u2', impersonator: { sub: 'admin-1' } }),
    );
    expect(impersonated.impersonator).toEqual({ sub: 'admin-1' });
  });

  it('rejects tokens signed with another secret, wrong audience or expired', () => {
    const tokens = makeTokens();
    const foreign = makeTokens('another-secret-value-that-is-also-32-plus-chars');
    expect(() => tokens.verifyAccessToken(foreign.signAccessToken({ userId: 'u1' }))).toThrow(
      /Invalid or expired access token/,
    );
    expect(() => tokens.verifyAccessToken('not-a-jwt')).toThrow(/Invalid or expired/);

    const expired = jwt.sign({ sub: 'u1', typ: 'access', scopes: {} }, ACCESS_SECRET, {
      algorithm: 'HS256',
      expiresIn: -10,
      issuer: 'learnloop',
      audience: 'learnloop-api',
    });
    expect(() => tokens.verifyAccessToken(expired)).toThrow(/Invalid or expired/);

    const wrongAudience = jwt.sign({ sub: 'u1', typ: 'access', scopes: {} }, ACCESS_SECRET, {
      algorithm: 'HS256',
      expiresIn: 60,
      issuer: 'learnloop',
      audience: 'other-service',
    });
    expect(() => tokens.verifyAccessToken(wrongAudience)).toThrow(/Invalid or expired/);
  });

  it('separates two-factor challenge tokens from access tokens', () => {
    const tokens = makeTokens();
    const challenge = tokens.signTwoFactorChallenge('user-123');
    expect(tokens.verifyTwoFactorChallenge(challenge)).toBe('user-123');
    expect(() => tokens.verifyAccessToken(challenge)).toThrow(/Invalid or expired access token/);

    const access = tokens.signAccessToken({ userId: 'user-123' });
    expect(() => tokens.verifyTwoFactorChallenge(access)).toThrow(
      /Invalid or expired two-factor challenge/,
    );
  });

  it('generates opaque refresh tokens and stores only their hash', () => {
    const tokens = makeTokens();
    const first = tokens.generateRefreshToken();
    const second = tokens.generateRefreshToken();
    expect(first.token).not.toBe(second.token);
    expect(first.token.length).toBeGreaterThanOrEqual(40);
    expect(first.tokenHash).toHaveLength(64);
    expect(first.tokenHash).not.toContain(first.token);
    expect(tokens.hashToken(first.token)).toBe(first.tokenHash);
  });
});

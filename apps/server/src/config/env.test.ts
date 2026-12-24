import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { DEV_SECRETS, validateEnv } from './env';

const productionEnv = {
  NODE_ENV: 'production',
  DATABASE_URL: 'postgresql://app:strong-db-password@db.internal:5432/learnloop',
  WEB_ORIGIN: 'https://learnloop.example.com',
  REDIS_URL: 'rediss://cache.internal:6379',
  JWT_ACCESS_SECRET: 'a'.repeat(48),
  OTP_HASH_SECRET: 'c'.repeat(48),
  ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  PII_PSEUDONYM_SECRET: 'p'.repeat(48),
  HLS_SIGNING_SECRET: 'h'.repeat(48),
};

describe('validateEnv', () => {
  it('applies sane development defaults', () => {
    const env = validateEnv({});
    expect(env.NODE_ENV).toBe('development');
    expect(env.API_PORT).toBe(4000);
    expect(env.WEB_ORIGIN).toBe('http://localhost:3000');
    expect(env.DATABASE_URL).toContain('learnloop_app');
    expect(env.REDIS_URL).toBe('redis://localhost:6379');
    expect(env.JWT_ACCESS_SECRET).toBe(DEV_SECRETS.JWT_ACCESS_SECRET);
    expect(env.REFRESH_TOKEN_TTL_DAYS).toBe(30);
    expect(env.GOOGLE_CLIENT_ID).toBe('');
  });

  it('coerces numeric strings coming from process.env', () => {
    const env = validateEnv({ API_PORT: '8080' });
    expect(env.API_PORT).toBe(8080);
  });

  it('rejects an invalid port with a readable error', () => {
    expect(() => validateEnv({ API_PORT: 'not-a-port' })).toThrow(/API_PORT/);
    expect(() => validateEnv({ API_PORT: '70000' })).toThrow(/API_PORT/);
  });

  it('rejects an empty database url', () => {
    expect(() => validateEnv({ DATABASE_URL: '' })).toThrow(/DATABASE_URL/);
  });

  it('rejects weak or malformed secrets in every environment', () => {
    expect(() => validateEnv({ JWT_ACCESS_SECRET: 'too-short' })).toThrow(/JWT_ACCESS_SECRET/);
    expect(() => validateEnv({ OTP_HASH_SECRET: 'too-short' })).toThrow(/OTP_HASH_SECRET/);
    expect(() => validateEnv({ ENCRYPTION_KEY: 'not-a-32-byte-key' })).toThrow(/ENCRYPTION_KEY/);
    expect(() => validateEnv({ PII_PSEUDONYM_SECRET: 'too-short' })).toThrow(/PII_PSEUDONYM_SECRET/);
  });

  it('accepts a properly configured production environment', () => {
    const env = validateEnv(productionEnv);
    expect(env.NODE_ENV).toBe('production');
    expect(env.WEB_ORIGIN).toBe('https://learnloop.example.com');
  });

  it('refuses development placeholder secrets in production', () => {
    expect(() =>
      validateEnv({ ...productionEnv, JWT_ACCESS_SECRET: DEV_SECRETS.JWT_ACCESS_SECRET }),
    ).toThrow(/JWT_ACCESS_SECRET must not use the development placeholder/);
    expect(() =>
      validateEnv({ ...productionEnv, OTP_HASH_SECRET: DEV_SECRETS.OTP_HASH_SECRET }),
    ).toThrow(/OTP_HASH_SECRET/);
    expect(() =>
      validateEnv({ ...productionEnv, ENCRYPTION_KEY: DEV_SECRETS.ENCRYPTION_KEY }),
    ).toThrow(/ENCRYPTION_KEY must not use the development placeholder/);
    expect(() =>
      validateEnv({ ...productionEnv, PII_PSEUDONYM_SECRET: DEV_SECRETS.PII_PSEUDONYM_SECRET }),
    ).toThrow(/PII_PSEUDONYM_SECRET must not use the development placeholder/);
    expect(() =>
      validateEnv({ ...productionEnv, HLS_SIGNING_SECRET: DEV_SECRETS.HLS_SIGNING_SECRET }),
    ).toThrow(/HLS_SIGNING_SECRET must not use the development placeholder/);
    expect(() =>
      validateEnv({
        ...productionEnv,
        DATABASE_URL: 'postgresql://learnloop_app:learnloop_app@localhost:5432/learnloop',
      }),
    ).toThrow(/DATABASE_URL must not use the development default/);
  });

  it('requires https WEB_ORIGIN in production', () => {
    expect(() =>
      validateEnv({ ...productionEnv, WEB_ORIGIN: 'http://localhost:3000' }),
    ).toThrow(/WEB_ORIGIN must use https/);
  });
});

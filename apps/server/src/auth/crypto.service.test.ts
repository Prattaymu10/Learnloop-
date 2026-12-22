import { randomBytes } from 'node:crypto';
import type { ConfigService } from '@nestjs/config';
import { describe, expect, it } from 'vitest';
import type { Env } from '../config/env';
import { CryptoService } from './crypto.service';

function makeCrypto(overrides: Partial<Record<keyof Env, string>> = {}): CryptoService {
  const values: Record<string, string> = {
    ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    OTP_HASH_SECRET: 'otp-secret-for-tests-at-least-32-chars',
    ...overrides,
  };
  const config = {
    get: (key: string) => values[key],
  } as unknown as ConfigService<Env, true>;
  return new CryptoService(config);
}

describe('CryptoService', () => {
  it('hashes values with SHA-256 hex', () => {
    const crypto = makeCrypto();
    expect(crypto.sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    expect(crypto.sha256Hex('abc')).not.toBe(crypto.sha256Hex('abd'));
  });

  it('peppers OTP hashes and binds them to phone + purpose', () => {
    const crypto = makeCrypto();
    const base = crypto.hashOneTimeCode('+8801712345678', 'login', '123456');
    expect(base).toMatch(/^[0-9a-f]{64}$/);
    expect(crypto.hashOneTimeCode('+8801712345678', 'login', '123456')).toBe(base);
    expect(crypto.hashOneTimeCode('+8801712345679', 'login', '123456')).not.toBe(base);
    expect(crypto.hashOneTimeCode('+8801712345678', 'guardian_link', '123456')).not.toBe(base);

    const otherPepper = makeCrypto({ OTP_HASH_SECRET: 'another-otp-secret-of-32-plus-chars' });
    expect(otherPepper.hashOneTimeCode('+8801712345678', 'login', '123456')).not.toBe(base);
  });

  it('hashes guardian link codes canonically (uppercase, no separators) and globally peppered', () => {
    const crypto = makeCrypto();
    const hash = crypto.hashGuardianLinkCode('abcd-efgh');
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(crypto.hashGuardianLinkCode('ABCD EFGH')).toBe(hash);
    expect(crypto.hashGuardianLinkCode('ABCD-EFGI')).not.toBe(hash);

    const otherPepper = makeCrypto({ OTP_HASH_SECRET: 'another-otp-secret-of-32-plus-chars' });
    expect(otherPepper.hashGuardianLinkCode('ABCD-EFGH')).not.toBe(hash);
    expect(crypto.hashGuardianLinkCode('ABCD-EFGH')).not.toBe(
      crypto.hashOneTimeCode('ABCD-EFGH', 'guardian_link_code', ''),
    );
  });

  it('encrypts and decrypts secrets with AES-256-GCM', () => {
    const crypto = makeCrypto();
    const secret = 'JBSWY3DPEHPK3PXP';
    const encrypted = crypto.encryptSecret(secret);
    expect(encrypted.startsWith('v1.')).toBe(true);
    expect(encrypted).not.toContain(secret);
    expect(encrypted.split('.')).toHaveLength(4);
    expect(crypto.decryptSecret(encrypted)).toBe(secret);

    const second = crypto.encryptSecret(secret);
    expect(second).not.toBe(encrypted);
    expect(crypto.decryptSecret(second)).toBe(secret);
  });

  it('detects tampered ciphertext and rejects wrong keys', () => {
    const crypto = makeCrypto();
    const encrypted = crypto.encryptSecret('secret-value');
    const parts = encrypted.split('.');
    const tampered = `${parts[0]}.${parts[1]}.${parts[2]}.${parts[3].slice(0, -2)}AA`;
    expect(() => crypto.decryptSecret(tampered)).toThrow();

    const other = makeCrypto();
    expect(() => other.decryptSecret(encrypted)).toThrow();
    expect(() => crypto.decryptSecret('v0.a.b.c')).toThrow(/Unsupported/);
  });

  it('rejects a key that is not 32 bytes', () => {
    expect(() => makeCrypto({ ENCRYPTION_KEY: Buffer.from('short').toString('base64') })).toThrow(
      /32 bytes/,
    );
  });
});

import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env';

/**
 * Cryptographic helpers for auth (FR-1.1–1.3, §14.1):
 *  - SHA-256 hashes opaque refresh tokens before storage
 *  - HMAC-SHA-256 peppers OTP hashes (short numeric codes must not be a bare hash)
 *  - AES-256-GCM encrypts TOTP secrets at rest
 */
@Injectable()
export class CryptoService {
  private readonly encryptionKey: Buffer;
  private readonly otpHashSecret: string;

  constructor(config: ConfigService<Env, true>) {
    this.encryptionKey = Buffer.from(config.get('ENCRYPTION_KEY', { infer: true }), 'base64');
    if (this.encryptionKey.length !== 32) {
      throw new Error('ENCRYPTION_KEY must decode to 32 bytes');
    }
    this.otpHashSecret = config.get('OTP_HASH_SECRET', { infer: true });
  }

  sha256Hex(value: string): string {
    return createHash('sha256').update(value, 'utf8').digest('hex');
  }

  /** Bound to phone + purpose so a hash cannot be replayed across codes/rows. */
  hashOneTimeCode(phone: string, purpose: string, code: string): string {
    return createHmac('sha256', this.otpHashSecret)
      .update(`${purpose}:${phone}:${code}`, 'utf8')
      .digest('hex');
  }

  /**
   * Hash for a per-student guardian link code (FR-1.6). The code alone identifies
   * the student row, so it is peppered globally and normalized (uppercase, no
   * separators) before hashing.
   */
  hashGuardianLinkCode(code: string): string {
    const normalized = code.toUpperCase().replace(/[^A-Z0-9]/g, '');
    return createHmac('sha256', this.otpHashSecret)
      .update(`guardian_link_code:${normalized}`, 'utf8')
      .digest('hex');
  }

  /** Returns `v1.<iv>.<tag>.<ciphertext>` (base64url parts). */
  encryptSecret(plaintext: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.encryptionKey, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return [
      'v1',
      iv.toString('base64url'),
      tag.toString('base64url'),
      ciphertext.toString('base64url'),
    ].join('.');
  }

  decryptSecret(payload: string): string {
    const parts = payload.split('.');
    if (parts.length !== 4 || parts[0] !== 'v1') {
      throw new Error('Unsupported secret encoding');
    }
    const [, ivPart, tagPart, dataPart] = parts;
    const decipher = createDecipheriv(
      'aes-256-gcm',
      this.encryptionKey,
      Buffer.from(ivPart, 'base64url'),
    );
    decipher.setAuthTag(Buffer.from(tagPart, 'base64url'));
    return Buffer.concat([
      decipher.update(Buffer.from(dataPart, 'base64url')),
      decipher.final(),
    ]).toString('utf8');
  }
}

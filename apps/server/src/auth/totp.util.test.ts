import { describe, expect, it } from 'vitest';
import {
  base32Decode,
  base32Encode,
  generateTotp,
  generateTotpSecret,
  verifyTotp,
} from './totp.util';

// RFC 6238 Appendix B test secret: ASCII "12345678901234567890".
const RFC_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

describe('TOTP utilities (RFC 6238)', () => {
  it('encodes and decodes base32 without padding', () => {
    const raw = Buffer.from('12345678901234567890', 'ascii');
    expect(base32Encode(raw)).toBe(RFC_SECRET);
    expect(base32Decode(RFC_SECRET).equals(raw)).toBe(true);
    expect(base32Decode(`${RFC_SECRET}====`).equals(raw)).toBe(true);
    expect(() => base32Decode('NOT-BASE32!')).toThrow(/Invalid base32/);
  });

  it('matches the RFC 6238 SHA-1 test vectors (6-digit truncation)', () => {
    expect(generateTotp(RFC_SECRET, { timestampMs: 59_000 })).toBe('287082');
    expect(generateTotp(RFC_SECRET, { timestampMs: 1_111_111_109_000 })).toBe('081804');
    expect(generateTotp(RFC_SECRET, { timestampMs: 1_234_567_890_000 })).toBe('005924');
    expect(generateTotp(RFC_SECRET, { timestampMs: 2_000_000_000_000 })).toBe('279037');
    expect(generateTotp(RFC_SECRET, { timestampMs: 20_000_000_000_000 })).toBe('353130');
  });

  it('verifies codes inside the +/- 1 step window only', () => {
    const codeAt59s = '287082';
    expect(verifyTotp(RFC_SECRET, codeAt59s, { timestampMs: 59_000 })).toBe(true);
    expect(verifyTotp(RFC_SECRET, codeAt59s, { timestampMs: 89_000 })).toBe(true);
    expect(verifyTotp(RFC_SECRET, codeAt59s, { timestampMs: 89_000, window: 0 })).toBe(false);
    expect(verifyTotp(RFC_SECRET, codeAt59s, { timestampMs: 200_000 })).toBe(false);
  });

  it('rejects malformed tokens and invalid secrets', () => {
    expect(verifyTotp(RFC_SECRET, '12345', { timestampMs: 59_000 })).toBe(false);
    expect(verifyTotp(RFC_SECRET, 'abcdef', { timestampMs: 59_000 })).toBe(false);
    expect(verifyTotp('!!!!!!!!', '123456', { timestampMs: 59_000 })).toBe(false);
    expect(verifyTotp(RFC_SECRET, '287082', { timestampMs: 59_000 })).toBe(true);
  });

  it('generates 160-bit base32 secrets', () => {
    const secret = generateTotpSecret();
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(generateTotpSecret()).not.toBe(secret);
  });
});

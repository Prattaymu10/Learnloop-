import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/** RFC 4648 base32 (no padding), as used by authenticator apps. */
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export const TOTP_STEP_SECONDS = 30;
export const TOTP_DIGITS = 6;

export function base32Encode(buffer: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

export function base32Decode(input: string): Buffer {
  const normalized = input.toUpperCase().replace(/=+$/, '').replace(/\s+/g, '');
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const char of normalized) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index === -1) throw new Error('Invalid base32 secret');
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export function generateTotpSecret(bytes = 20): string {
  return base32Encode(randomBytes(bytes));
}

/** RFC 4226 HOTP / RFC 6238 TOTP (HMAC-SHA1, 30 s step, 6 digits by default). */
export function generateHotp(
  secret: Buffer,
  counter: number,
  digits = TOTP_DIGITS,
): string {
  const message = Buffer.alloc(8);
  message.writeUInt32BE(Math.floor(counter / 0x1_0000_0000), 0);
  message.writeUInt32BE(counter >>> 0, 4);
  const digest = createHmac('sha1', secret).update(message).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary =
    ((digest[offset] & 0x7f) << 24) |
    (digest[offset + 1] << 16) |
    (digest[offset + 2] << 8) |
    digest[offset + 3];
  return String(binary % 10 ** digits).padStart(digits, '0');
}

export function generateTotp(
  secretBase32: string,
  options: { timestampMs?: number; stepSeconds?: number; digits?: number } = {},
): string {
  const stepSeconds = options.stepSeconds ?? TOTP_STEP_SECONDS;
  const counter = Math.floor((options.timestampMs ?? Date.now()) / 1000 / stepSeconds);
  return generateHotp(base32Decode(secretBase32), counter, options.digits ?? TOTP_DIGITS);
}

export function verifyTotp(
  secretBase32: string,
  token: string,
  options: { timestampMs?: number; window?: number; stepSeconds?: number; digits?: number } = {},
): boolean {
  const digits = options.digits ?? TOTP_DIGITS;
  const normalized = token.replace(/\s+/g, '');
  if (!new RegExp(`^\\d{${digits}}$`).test(normalized)) return false;

  let secret: Buffer;
  try {
    secret = base32Decode(secretBase32);
  } catch {
    return false;
  }
  const stepSeconds = options.stepSeconds ?? TOTP_STEP_SECONDS;
  const window = options.window ?? 1;
  const current = Math.floor((options.timestampMs ?? Date.now()) / 1000 / stepSeconds);
  const candidate = Buffer.from(normalized, 'utf8');

  for (let offset = -window; offset <= window; offset += 1) {
    if (current + offset < 0) continue;
    const expected = Buffer.from(generateHotp(secret, current + offset, digits), 'utf8');
    if (expected.length === candidate.length && timingSafeEqual(expected, candidate)) {
      return true;
    }
  }
  return false;
}

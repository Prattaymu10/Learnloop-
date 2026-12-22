import { describe, expect, it } from 'vitest';
import { PasswordService } from './password.service';

describe('PasswordService', () => {
  const passwords = new PasswordService();

  it('hashes with Argon2id and verifies the original password', async () => {
    const hash = await passwords.hash('correct horse battery staple');
    expect(hash.startsWith('$argon2id$')).toBe(true);
    expect(hash).not.toContain('correct horse battery staple');
    expect(await passwords.verify(hash, 'correct horse battery staple')).toBe(true);
    expect(await passwords.verify(hash, 'wrong password')).toBe(false);
  });

  it('uses a unique salt per hash', async () => {
    const [a, b] = await Promise.all([passwords.hash('same-password'), passwords.hash('same-password')]);
    expect(a).not.toBe(b);
  });

  it('returns false for missing or malformed hashes without throwing', async () => {
    expect(await passwords.verify(null, 'anything')).toBe(false);
    expect(await passwords.verify(undefined, 'anything')).toBe(false);
    expect(await passwords.verify('not-a-hash', 'anything')).toBe(false);
  });
});

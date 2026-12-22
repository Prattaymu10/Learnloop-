import { Injectable } from '@nestjs/common';
import { Algorithm, hash, verify } from '@node-rs/argon2';

/** OWASP-recommended baseline for Argon2id (19 MiB, 2 iterations, 1 lane). */
const ARGON2_OPTIONS = {
  algorithm: Algorithm.Argon2id,
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
} as const;

@Injectable()
export class PasswordService {
  private dummyHash?: Promise<string>;

  hash(password: string): Promise<string> {
    return hash(password, ARGON2_OPTIONS);
  }

  /**
   * Verifies a password against an Argon2id hash. When `storedHash` is missing
   * (unknown user / OTP-only account) a dummy verification is still performed so
   * response timing does not reveal whether the account exists.
   */
  async verify(storedHash: string | null | undefined, password: string): Promise<boolean> {
    if (!storedHash) {
      this.dummyHash ??= this.hash('learnloop-dummy-password');
      try {
        await verify(await this.dummyHash, password);
      } catch {
        // ignore dummy failures
      }
      return false;
    }
    try {
      return await verify(storedHash, password);
    } catch {
      return false;
    }
  }
}

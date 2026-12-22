import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { totpSecrets } from '@learnloop/db';
import { eq } from 'drizzle-orm';
import { DatabaseService } from '../database/database.service';
import { CryptoService } from './crypto.service';
import { generateTotpSecret, verifyTotp } from './totp.util';

export interface TotpSetupResult {
  secret: string;
  otpauthUrl: string;
}

/**
 * TOTP 2FA (FR-1.3, §14.1): the secret is generated server-side, stored as
 * AES-256-GCM ciphertext (`totp_secrets`, user-isolated by RLS) and only counts
 * as active once the user confirms a valid code.
 */
@Injectable()
export class TotpService {
  constructor(
    private readonly db: DatabaseService,
    private readonly crypto: CryptoService,
  ) {}

  async status(userId: string): Promise<{ enabled: boolean; pending: boolean }> {
    const rows = await this.db.withUser(userId, (tx) =>
      tx
        .select({ confirmedAt: totpSecrets.confirmedAt })
        .from(totpSecrets)
        .where(eq(totpSecrets.userId, userId))
        .limit(1),
    );
    const row = rows[0];
    return { enabled: Boolean(row?.confirmedAt), pending: Boolean(row && !row.confirmedAt) };
  }

  async isEnabled(userId: string): Promise<boolean> {
    return (await this.status(userId)).enabled;
  }

  async setup(userId: string, accountLabel: string): Promise<TotpSetupResult> {
    const current = await this.status(userId);
    if (current.enabled) {
      throw new ConflictException('Two-factor authentication is already enabled');
    }

    const secret = generateTotpSecret();
    const secretEnc = this.crypto.encryptSecret(secret);
    await this.db.withUser(userId, (tx) =>
      tx
        .insert(totpSecrets)
        .values({ userId, secretEnc })
        .onConflictDoUpdate({
          target: totpSecrets.userId,
          set: { secretEnc, confirmedAt: null, updatedAt: new Date() },
        }),
    );

    const label = encodeURIComponent(`LearnLoop:${accountLabel}`);
    const otpauthUrl =
      `otpauth://totp/${label}?secret=${secret}&issuer=LearnLoop` +
      '&algorithm=SHA1&digits=6&period=30';
    return { secret, otpauthUrl };
  }

  async enable(userId: string, code: string): Promise<void> {
    const row = await this.getRow(userId);
    if (!row) {
      throw new BadRequestException('Start two-factor setup before enabling it');
    }
    if (row.confirmedAt) {
      throw new ConflictException('Two-factor authentication is already enabled');
    }
    if (!this.checkCode(row.secretEnc, code)) {
      throw new BadRequestException('Invalid authenticator code');
    }
    await this.db.withUser(userId, (tx) =>
      tx
        .update(totpSecrets)
        .set({ confirmedAt: new Date(), updatedAt: new Date() })
        .where(eq(totpSecrets.userId, userId)),
    );
  }

  async disable(userId: string, code: string): Promise<void> {
    const row = await this.getRow(userId);
    if (!row?.confirmedAt) {
      throw new BadRequestException('Two-factor authentication is not enabled');
    }
    if (!this.checkCode(row.secretEnc, code)) {
      throw new BadRequestException('Invalid authenticator code');
    }
    await this.db.withUser(userId, (tx) =>
      tx.delete(totpSecrets).where(eq(totpSecrets.userId, userId)),
    );
  }

  /** Used during login: verifies a TOTP code against the confirmed secret. */
  async verifyForUser(userId: string, code: string): Promise<boolean> {
    const row = await this.getRow(userId);
    if (!row?.confirmedAt) return false;
    return this.checkCode(row.secretEnc, code);
  }

  private async getRow(
    userId: string,
  ): Promise<{ secretEnc: string; confirmedAt: Date | null } | undefined> {
    const rows = await this.db.withUser(userId, (tx) =>
      tx
        .select({ secretEnc: totpSecrets.secretEnc, confirmedAt: totpSecrets.confirmedAt })
        .from(totpSecrets)
        .where(eq(totpSecrets.userId, userId))
        .limit(1),
    );
    return rows[0];
  }

  private checkCode(secretEnc: string, code: string): boolean {
    try {
      const secret = this.crypto.decryptSecret(secretEnc);
      return verifyTotp(secret, code);
    } catch {
      return false;
    }
  }
}

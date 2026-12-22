import { randomInt } from 'node:crypto';
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { OtpPurpose } from '@learnloop/db';
import { sql } from 'drizzle-orm';
import { DatabaseService } from '../database/database.service';
import { RATE_LIMITS } from '../redis/rate-limit.policies';
import { RateLimitService } from '../redis/rate-limit.service';
import type { Env } from '../config/env';
import { CryptoService } from './crypto.service';

export const OTP_TTL_SECONDS = 5 * 60;
export const OTP_MAX_ATTEMPTS = 5;
export const OTP_SENDS_PER_PHONE_PER_HOUR = RATE_LIMITS.otpSendPerPhone.limit;
export const OTP_SENDS_PER_IP_PER_HOUR = RATE_LIMITS.otpSendPerIp.limit;

export interface OtpRequestResult {
  expiresInSeconds: number;
  /** Present only outside production while no SMS gateway is wired (local dev). */
  devCode?: string;
}

/**
 * Phone OTP flow (FR-1.1): 6-digit code, HMAC-hashed at rest, 5-minute expiry,
 * 5 attempts, rate-limited per phone and per IP through Redis.
 */
@Injectable()
export class OtpService {
  private readonly logger = new Logger(OtpService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly crypto: CryptoService,
    private readonly rateLimit: RateLimitService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  async request(
    phone: string,
    ip: string | undefined,
    purpose: OtpPurpose = 'login',
  ): Promise<OtpRequestResult> {
    await this.rateLimit.assertPolicy('otpSendPerPhone', phone);
    await this.rateLimit.assertPolicy('otpSendPerIp', ip ?? 'unknown');

    const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
    const codeHash = this.crypto.hashOneTimeCode(phone, purpose, code);
    const expiresAt = new Date(Date.now() + OTP_TTL_SECONDS * 1000);

    await this.db.transaction(async (tx) => {
      await tx.execute(
        sql`select auth_create_otp(${phone}, ${purpose}, ${codeHash}, ${expiresAt}, ${ip ?? null})`,
      );
    });

    // SMS delivery is stubbed until a gateway is configured. Outside production
    // the code is returned so the flow can be exercised without an SMS provider.
    if (this.config.get('NODE_ENV', { infer: true }) !== 'production') {
      return { expiresInSeconds: OTP_TTL_SECONDS, devCode: code };
    }
    this.logger.log(`OTP generated for ${maskPhone(phone)} (SMS gateway not yet configured)`);
    return { expiresInSeconds: OTP_TTL_SECONDS };
  }

  async verify(
    phone: string,
    code: string,
    ip: string | undefined,
    purpose: OtpPurpose = 'login',
  ): Promise<void> {
    await this.rateLimit.assertPolicy('otpVerifyPerPhone', phone);
    await this.rateLimit.assertPolicy('otpVerifyPerIp', ip ?? 'unknown');

    const codeHash = this.crypto.hashOneTimeCode(phone, purpose, code);
    const status = await this.db.transaction(async (tx) => {
      const result = await tx.execute(
        sql`select auth_verify_otp(${phone}, ${purpose}, ${codeHash}) as status`,
      );
      return (result.rows[0] as { status?: string } | undefined)?.status;
    });

    if (status !== 'ok') {
      throw new BadRequestException({
        title: 'Bad Request',
        detail: 'Invalid or expired verification code.',
      });
    }
  }
}

export function maskPhone(phone: string): string {
  if (phone.length <= 6) return '***';
  return `${phone.slice(0, 4)}${'*'.repeat(phone.length - 6)}${phone.slice(-2)}`;
}

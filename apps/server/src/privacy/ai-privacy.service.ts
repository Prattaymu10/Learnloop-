import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { users } from '@learnloop/db';
import { eq } from 'drizzle-orm';
import type { Env } from '../config/env';
import { DatabaseService } from '../database/database.service';
import {
  buildPseudonym,
  pseudonymizeAiPayload,
  type AiPseudonymContext,
  type PseudonymizedPayload,
} from './pseudonym.util';

export interface AiActorProfile {
  id: string;
  fullName?: string | null;
  email?: string | null;
  phone?: string | null;
  dateOfBirth?: string | null;
}

/**
 * Builds pseudonymized AI payloads (FR-1.13). AI features (Phase 5 tutor,
 * semantic search, grading explanations) must route every user prompt/payload
 * through `forUser` or `pseudonymize` before calling a model provider.
 */
@Injectable()
export class AiPrivacyService {
  constructor(
    private readonly config: ConfigService<Env, true>,
    private readonly db: DatabaseService,
  ) {}

  /** Stable pseudonym for a user within an institution (no PII). */
  pseudonymFor(institutionId: string, userId: string, prefix?: string): string {
    const secret = this.config.get('PII_PSEUDONYM_SECRET', { infer: true });
    return buildPseudonym(secret, institutionId, userId, prefix ?? 'usr');
  }

  contextFor(institutionId: string, actor: AiActorProfile): AiPseudonymContext {
    return {
      secret: this.config.get('PII_PSEUDONYM_SECRET', { infer: true }),
      institutionId,
      userId: actor.id,
      fullName: actor.fullName ?? null,
      email: actor.email ?? null,
      phone: actor.phone ?? null,
      dateOfBirth: actor.dateOfBirth ?? null,
    };
  }

  pseudonymize<T>(
    payload: T,
    institutionId: string,
    actor: AiActorProfile,
  ): PseudonymizedPayload<T> {
    return pseudonymizeAiPayload(payload, this.contextFor(institutionId, actor));
  }

  /** Loads the actor profile under RLS context and pseudonymizes the payload. */
  async forUser<T>(
    payload: T,
    institutionId: string,
    userId: string,
  ): Promise<PseudonymizedPayload<T>> {
    const rows = await this.db.withContext(institutionId, userId, (tx) =>
      tx
        .select({
          id: users.id,
          fullName: users.fullName,
          email: users.email,
          phone: users.phone,
          dateOfBirth: users.dateOfBirth,
        })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1),
    );
    if (!rows[0]) {
      throw new Error(`Cannot pseudonymize payload: user ${userId} is not visible in this institution`);
    }
    return this.pseudonymize(payload, institutionId, rows[0]);
  }
}

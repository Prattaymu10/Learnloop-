import { Module } from '@nestjs/common';
import { AiPrivacyService } from './ai-privacy.service';

/** Privacy helpers for AI payloads and minor/guardian-consent policy (FR-1.13). */
@Module({
  providers: [AiPrivacyService],
  exports: [AiPrivacyService],
})
export class PrivacyModule {}

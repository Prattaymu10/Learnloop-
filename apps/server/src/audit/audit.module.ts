import { Global, Module } from '@nestjs/common';
import { AuditService } from './audit.service';

/** Append-only audit trail (FR-1.11); global so feature modules can record events. */
@Global()
@Module({
  providers: [AuditService],
  exports: [AuditService],
})
export class AuditModule {}

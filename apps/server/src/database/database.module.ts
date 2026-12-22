import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createDb, type DatabaseHandle } from '@learnloop/db';
import type { Env } from '../config/env';
import { DATABASE_HANDLE, DatabaseService } from './database.service';

@Global()
@Module({
  providers: [
    {
      provide: DATABASE_HANDLE,
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>): DatabaseHandle =>
        createDb(config.get('DATABASE_URL', { infer: true }), {
          max: 10,
          connectionTimeoutMillis: 2_000,
          idleTimeoutMillis: 30_000,
          application_name: 'learnloop-api',
        }),
    },
    DatabaseService,
  ],
  exports: [DatabaseService],
})
export class DatabaseModule {}

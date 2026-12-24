import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env';
import { storageDriverFactory, StorageService } from './storage.service';
import { STORAGE_DRIVER } from './storage.types';

/** Global storage driver module (Phase 2, Module 2). */
@Global()
@Module({
  providers: [
    {
      provide: STORAGE_DRIVER,
      inject: [ConfigService],
      useFactory: storageDriverFactory,
    },
    StorageService,
  ],
  exports: [STORAGE_DRIVER, StorageService],
})
export class StorageModule {}

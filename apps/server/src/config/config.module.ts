import path from 'node:path';
import { ConfigModule } from '@nestjs/config';
import { validateEnv } from './env';

/**
 * Shared, global config module for every entry point (api, worker, scheduler).
 * Loads the repo-root `.env` (entry points run with cwd=apps/server) and
 * validates it with Zod before any provider is instantiated.
 */
export const AppConfigModule = ConfigModule.forRoot({
  isGlobal: true,
  cache: true,
  validate: validateEnv,
  envFilePath: [path.resolve(process.cwd(), '../../.env'), '.env'],
});

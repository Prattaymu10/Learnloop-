import path from 'node:path';
import { config } from 'dotenv';
import { defineConfig } from 'drizzle-kit';

// The repo keeps a single .env at the root; pnpm runs this package with cwd=packages/db.
config({ path: path.resolve(process.cwd(), '../../.env'), quiet: true });

export default defineConfig({
  schema: './src/schema/index.ts',
  out: './drizzle',
  dialect: 'postgresql',
  casing: 'snake_case',
  dbCredentials: {
    // drizzle-kit must connect as the table owner (admin), never as the RLS-bound app role.
    url:
      process.env.DATABASE_ADMIN_URL ??
      'postgresql://learnloop:learnloop@localhost:5432/learnloop',
  },
  verbose: true,
  strict: true,
});

import { PERMISSION_DESCRIPTIONS, PERMISSIONS } from '@learnloop/shared';
import { createDb } from './client.js';
import { databaseUrl } from './config.js';
import { permissions } from './schema/index.js';

/**
 * Phase 0 seed: the global permission catalogue.
 * Institution demo data and system-role seeding arrive with Phase 1.
 */
async function main(): Promise<void> {
  const handle = createDb(databaseUrl());
  try {
    await handle.db
      .insert(permissions)
      .values(PERMISSIONS.map((key) => ({ key, description: PERMISSION_DESCRIPTIONS[key] })))
      .onConflictDoNothing();

    console.log(`Seeded ${PERMISSIONS.length} permissions (idempotent).`);
  } finally {
    await handle.close();
  }
}

main().catch((error: unknown) => {
  console.error('Seed failed:', error);
  process.exit(1);
});

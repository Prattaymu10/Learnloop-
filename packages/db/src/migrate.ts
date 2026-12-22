import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import { adminDatabaseUrl, migrationsFolder } from './config.js';

/** Local-development default mirrored in .env.example; production must set APP_DB_PASSWORD. */
const DEV_APP_DB_PASSWORD = 'learnloop_app';

/**
 * Sets the `learnloop_app` password from APP_DB_PASSWORD (never hardcoded in SQL).
 * The password is passed through a session GUC and formatted server-side with
 * %L, so arbitrary characters are safe and the value never appears in an error.
 */
async function provisionAppRole(pool: Pool): Promise<void> {
  const password = process.env.APP_DB_PASSWORD ?? DEV_APP_DB_PASSWORD;
  if (process.env.NODE_ENV === 'production' && password === DEV_APP_DB_PASSWORD) {
    throw new Error('APP_DB_PASSWORD must be set to a strong secret in production');
  }
  await pool.query(`select set_config('learnloop.provision_password', $1, false)`, [password]);
  try {
    await pool.query(`
      DO $$
      BEGIN
        EXECUTE format(
          'ALTER ROLE learnloop_app WITH LOGIN PASSWORD %L',
          current_setting('learnloop.provision_password')
        );
      END
      $$;
    `);
  } finally {
    await pool.query(`select set_config('learnloop.provision_password', '', false)`);
  }
  console.log('Provisioned learnloop_app role password from APP_DB_PASSWORD.');
}

async function main(): Promise<void> {
  // Migrations run as the table owner (admin role); runtime traffic uses learnloop_app.
  const pool = new Pool({ connectionString: adminDatabaseUrl() });
  try {
    const db = drizzle(pool);
    console.log(`Applying migrations from ${migrationsFolder} ...`);
    await migrate(db, { migrationsFolder });
    console.log('Migrations applied.');
    await provisionAppRole(pool);
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error('Migration failed:', error);
  process.exit(1);
});

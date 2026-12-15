-- Runs once on first container initialisation as the Postgres superuser.
-- The Drizzle migration `0000_extensions` repeats these idempotently so that
-- managed Postgres providers (where this init script does not run) work too.

CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

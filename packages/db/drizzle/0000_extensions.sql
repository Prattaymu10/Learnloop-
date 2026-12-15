-- Extensions required by LearnLoop (spec §3.1, §13.2).
-- pgvector      -> content_chunks.embedding vector(N) + HNSW cosine index (Phase 5)
-- pg_trgm       -> trigram search for Bangla/English text (Phase 5)
-- pgcrypto      -> gen_random_uuid() on Postgres < 13 fallbacks / digest helpers
CREATE EXTENSION IF NOT EXISTS vector;
--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS pg_trgm;
--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS pgcrypto;

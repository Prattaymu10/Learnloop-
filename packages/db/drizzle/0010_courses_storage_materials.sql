CREATE TABLE "storage_blobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"institution_id" uuid NOT NULL,
	"sha256" text NOT NULL,
	"size_bytes" bigint NOT NULL,
	"mime_type" text,
	"storage_key" text NOT NULL,
	"ref_count" integer DEFAULT 0 NOT NULL,
	"orphaned_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "upload_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"institution_id" uuid NOT NULL,
	"section_id" uuid,
	"created_by_user_id" uuid,
	"context" text DEFAULT 'lesson' NOT NULL,
	"original_filename" text NOT NULL,
	"mime_type" text,
	"size_bytes" bigint NOT NULL,
	"expected_sha256" text,
	"chunk_size_bytes" integer NOT NULL,
	"total_chunks" integer NOT NULL,
	"received_chunks" integer[] DEFAULT '{}'::integer[] NOT NULL,
	"driver_upload_id" text,
	"chunk_etags" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "uploads" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"institution_id" uuid NOT NULL,
	"upload_session_id" uuid,
	"section_id" uuid,
	"created_by_user_id" uuid,
	"context" text DEFAULT 'lesson' NOT NULL,
	"original_filename" text NOT NULL,
	"mime_type" text,
	"size_bytes" bigint NOT NULL,
	"sha256" text NOT NULL,
	"status" text DEFAULT 'quarantined' NOT NULL,
	"storage_key" text NOT NULL,
	"blob_id" uuid,
	"scan_note" text,
	"scanned_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "lesson_materials" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"institution_id" uuid NOT NULL,
	"section_id" uuid NOT NULL,
	"upload_id" uuid,
	"blob_id" uuid NOT NULL,
	"title" text NOT NULL,
	"description" text,
	"original_filename" text NOT NULL,
	"mime_type" text,
	"size_bytes" bigint NOT NULL,
	"sha256" text NOT NULL,
	"status" text DEFAULT 'clean' NOT NULL,
	"uploaded_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "institutions" ADD COLUMN "storage_used_bytes" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "institutions" ADD COLUMN "storage_reserved_bytes" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "storage_blobs" ADD CONSTRAINT "storage_blobs_institution_id_institutions_id_fk" FOREIGN KEY ("institution_id") REFERENCES "public"."institutions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "upload_sessions" ADD CONSTRAINT "upload_sessions_institution_id_institutions_id_fk" FOREIGN KEY ("institution_id") REFERENCES "public"."institutions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "upload_sessions" ADD CONSTRAINT "upload_sessions_section_id_sections_id_fk" FOREIGN KEY ("section_id") REFERENCES "public"."sections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "upload_sessions" ADD CONSTRAINT "upload_sessions_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uploads" ADD CONSTRAINT "uploads_institution_id_institutions_id_fk" FOREIGN KEY ("institution_id") REFERENCES "public"."institutions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uploads" ADD CONSTRAINT "uploads_upload_session_id_upload_sessions_id_fk" FOREIGN KEY ("upload_session_id") REFERENCES "public"."upload_sessions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uploads" ADD CONSTRAINT "uploads_section_id_sections_id_fk" FOREIGN KEY ("section_id") REFERENCES "public"."sections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uploads" ADD CONSTRAINT "uploads_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uploads" ADD CONSTRAINT "uploads_blob_id_storage_blobs_id_fk" FOREIGN KEY ("blob_id") REFERENCES "public"."storage_blobs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lesson_materials" ADD CONSTRAINT "lesson_materials_institution_id_institutions_id_fk" FOREIGN KEY ("institution_id") REFERENCES "public"."institutions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lesson_materials" ADD CONSTRAINT "lesson_materials_section_id_sections_id_fk" FOREIGN KEY ("section_id") REFERENCES "public"."sections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lesson_materials" ADD CONSTRAINT "lesson_materials_upload_id_uploads_id_fk" FOREIGN KEY ("upload_id") REFERENCES "public"."uploads"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lesson_materials" ADD CONSTRAINT "lesson_materials_blob_id_storage_blobs_id_fk" FOREIGN KEY ("blob_id") REFERENCES "public"."storage_blobs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lesson_materials" ADD CONSTRAINT "lesson_materials_uploaded_by_user_id_users_id_fk" FOREIGN KEY ("uploaded_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "storage_blobs_institution_sha_uq" ON "storage_blobs" USING btree ("institution_id","sha256");--> statement-breakpoint
CREATE INDEX "storage_blobs_institution_orphaned_idx" ON "storage_blobs" USING btree ("institution_id","orphaned_at");--> statement-breakpoint
CREATE INDEX "upload_sessions_institution_status_idx" ON "upload_sessions" USING btree ("institution_id","status","expires_at");--> statement-breakpoint
CREATE INDEX "upload_sessions_section_idx" ON "upload_sessions" USING btree ("institution_id","section_id");--> statement-breakpoint
CREATE INDEX "uploads_institution_section_status_idx" ON "uploads" USING btree ("institution_id","section_id","status");--> statement-breakpoint
CREATE INDEX "uploads_institution_sha_idx" ON "uploads" USING btree ("institution_id","sha256");--> statement-breakpoint
CREATE INDEX "uploads_blob_idx" ON "uploads" USING btree ("blob_id");--> statement-breakpoint
CREATE UNIQUE INDEX "lesson_materials_upload_uq" ON "lesson_materials" USING btree ("upload_id");--> statement-breakpoint
CREATE INDEX "lesson_materials_institution_section_idx" ON "lesson_materials" USING btree ("institution_id","section_id","status");--> statement-breakpoint
CREATE INDEX "lesson_materials_blob_idx" ON "lesson_materials" USING btree ("blob_id");
--> statement-breakpoint

-- =============================================================================
-- Phase 2 — Storage, upload sessions and lesson materials (Module 2)
-- Tenant isolation via RLS; section/role visibility is enforced by the
-- PermissionsGuard + PolicyService and by visibleSectionsWhere in SQL.
-- =============================================================================

ALTER TABLE "storage_blobs" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "storage_blobs" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "storage_blobs_tenant_isolation" ON "storage_blobs"
  FOR ALL TO learnloop_app
  USING ("institution_id" = public.current_institution_id())
  WITH CHECK ("institution_id" = public.current_institution_id());
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "storage_blobs" TO learnloop_app;
--> statement-breakpoint

ALTER TABLE "upload_sessions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "upload_sessions" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "upload_sessions_tenant_isolation" ON "upload_sessions"
  FOR ALL TO learnloop_app
  USING ("institution_id" = public.current_institution_id())
  WITH CHECK ("institution_id" = public.current_institution_id());
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "upload_sessions" TO learnloop_app;
--> statement-breakpoint

ALTER TABLE "uploads" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "uploads" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "uploads_tenant_isolation" ON "uploads"
  FOR ALL TO learnloop_app
  USING ("institution_id" = public.current_institution_id())
  WITH CHECK ("institution_id" = public.current_institution_id());
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "uploads" TO learnloop_app;
--> statement-breakpoint

ALTER TABLE "lesson_materials" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "lesson_materials" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "lesson_materials_tenant_isolation" ON "lesson_materials"
  FOR ALL TO learnloop_app
  USING ("institution_id" = public.current_institution_id())
  WITH CHECK ("institution_id" = public.current_institution_id());
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "lesson_materials" TO learnloop_app;

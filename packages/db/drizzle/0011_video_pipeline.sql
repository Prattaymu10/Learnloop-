-- =============================================================================
-- Phase 3 - Video lessons and background processing pipeline (Modules 2 & 3)
-- Tenant isolation via RLS on all five tables; worker/API code always sets
-- app.institution_id through DatabaseService.withContext/withTenant.
-- =============================================================================

CREATE TABLE "lessons" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"institution_id" uuid NOT NULL,
	"section_id" uuid NOT NULL,
	"asset_id" uuid NOT NULL,
	"upload_session_id" uuid,
	"upload_id" uuid,
	"blob_id" uuid,
	"created_by_user_id" uuid,
	"title" text NOT NULL,
	"description" text,
	"status" text DEFAULT 'uploading' NOT NULL,
	"processing_stage" text DEFAULT 'queued' NOT NULL,
	"processing_percent" integer DEFAULT 0 NOT NULL,
	"error_code" text,
	"error_message" text,
	"duration_seconds" double precision,
	"thumbnail_key" text,
	"sprite_key" text,
	"sprite_meta" jsonb,
	"hls_master_key" text,
	"playable_at" timestamp with time zone,
	"ready_at" timestamp with time zone,
	"failed_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	"discarded_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "media_assets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"institution_id" uuid NOT NULL,
	"upload_id" uuid,
	"blob_id" uuid,
	"sha256" text,
	"size_bytes" bigint NOT NULL,
	"original_filename" text NOT NULL,
	"mime_type" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"duration_seconds" double precision,
	"width" integer,
	"height" integer,
	"video_codec" text,
	"audio_codec" text,
	"frame_rate" double precision,
	"probe" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "media_renditions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"institution_id" uuid NOT NULL,
	"lesson_id" uuid NOT NULL,
	"name" text NOT NULL,
	"width" integer NOT NULL,
	"height" integer NOT NULL,
	"bandwidth" integer NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"playlist_key" text,
	"encryption_key_encrypted" text,
	"error_message" text,
	"ready_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "transcode_chunks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"institution_id" uuid NOT NULL,
	"lesson_id" uuid NOT NULL,
	"rendition" text NOT NULL,
	"chunk_index" integer NOT NULL,
	"start_ms" integer NOT NULL,
	"end_ms" integer NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"progress" integer DEFAULT 0 NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"storage_key" text,
	"error_code" text,
	"error_message" text,
	"started_at" timestamp with time zone,
	"ready_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "transcripts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"institution_id" uuid NOT NULL,
	"lesson_id" uuid NOT NULL,
	"language" text DEFAULT 'en' NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"provider" text,
	"model" text,
	"vtt_key" text,
	"text" text,
	"segments" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"error_message" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "lessons" ADD CONSTRAINT "lessons_institution_id_institutions_id_fk" FOREIGN KEY ("institution_id") REFERENCES "public"."institutions"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "lessons" ADD CONSTRAINT "lessons_section_id_sections_id_fk" FOREIGN KEY ("section_id") REFERENCES "public"."sections"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "lessons" ADD CONSTRAINT "lessons_asset_id_media_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."media_assets"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "lessons" ADD CONSTRAINT "lessons_upload_session_id_upload_sessions_id_fk" FOREIGN KEY ("upload_session_id") REFERENCES "public"."upload_sessions"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "lessons" ADD CONSTRAINT "lessons_upload_id_uploads_id_fk" FOREIGN KEY ("upload_id") REFERENCES "public"."uploads"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "lessons" ADD CONSTRAINT "lessons_blob_id_storage_blobs_id_fk" FOREIGN KEY ("blob_id") REFERENCES "public"."storage_blobs"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "lessons" ADD CONSTRAINT "lessons_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "media_assets" ADD CONSTRAINT "media_assets_institution_id_institutions_id_fk" FOREIGN KEY ("institution_id") REFERENCES "public"."institutions"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "media_assets" ADD CONSTRAINT "media_assets_upload_id_uploads_id_fk" FOREIGN KEY ("upload_id") REFERENCES "public"."uploads"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "media_assets" ADD CONSTRAINT "media_assets_blob_id_storage_blobs_id_fk" FOREIGN KEY ("blob_id") REFERENCES "public"."storage_blobs"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "media_renditions" ADD CONSTRAINT "media_renditions_institution_id_institutions_id_fk" FOREIGN KEY ("institution_id") REFERENCES "public"."institutions"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "media_renditions" ADD CONSTRAINT "media_renditions_lesson_id_lessons_id_fk" FOREIGN KEY ("lesson_id") REFERENCES "public"."lessons"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "transcode_chunks" ADD CONSTRAINT "transcode_chunks_institution_id_institutions_id_fk" FOREIGN KEY ("institution_id") REFERENCES "public"."institutions"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "transcode_chunks" ADD CONSTRAINT "transcode_chunks_lesson_id_lessons_id_fk" FOREIGN KEY ("lesson_id") REFERENCES "public"."lessons"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "transcripts" ADD CONSTRAINT "transcripts_institution_id_institutions_id_fk" FOREIGN KEY ("institution_id") REFERENCES "public"."institutions"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "transcripts" ADD CONSTRAINT "transcripts_lesson_id_lessons_id_fk" FOREIGN KEY ("lesson_id") REFERENCES "public"."lessons"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "lessons_upload_session_uq" ON "lessons" USING btree ("upload_session_id");
--> statement-breakpoint
CREATE INDEX "lessons_institution_section_status_idx" ON "lessons" USING btree ("institution_id","section_id","status");
--> statement-breakpoint
CREATE INDEX "lessons_institution_status_idx" ON "lessons" USING btree ("institution_id","status");
--> statement-breakpoint
CREATE INDEX "lessons_asset_idx" ON "lessons" USING btree ("asset_id");
--> statement-breakpoint
CREATE INDEX "lessons_blob_idx" ON "lessons" USING btree ("blob_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "media_assets_upload_uq" ON "media_assets" USING btree ("upload_id");
--> statement-breakpoint
CREATE INDEX "media_assets_institution_status_idx" ON "media_assets" USING btree ("institution_id","status");
--> statement-breakpoint
CREATE INDEX "media_assets_blob_idx" ON "media_assets" USING btree ("blob_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "media_renditions_lesson_name_uq" ON "media_renditions" USING btree ("lesson_id","name");
--> statement-breakpoint
CREATE INDEX "media_renditions_institution_lesson_idx" ON "media_renditions" USING btree ("institution_id","lesson_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "transcode_chunks_lesson_rendition_chunk_uq" ON "transcode_chunks" USING btree ("lesson_id","rendition","chunk_index");
--> statement-breakpoint
CREATE INDEX "transcode_chunks_institution_lesson_status_idx" ON "transcode_chunks" USING btree ("institution_id","lesson_id","status");
--> statement-breakpoint
CREATE UNIQUE INDEX "transcripts_lesson_language_uq" ON "transcripts" USING btree ("lesson_id","language");
--> statement-breakpoint
CREATE INDEX "transcripts_institution_lesson_idx" ON "transcripts" USING btree ("institution_id","lesson_id");
--> statement-breakpoint

ALTER TABLE "media_assets" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "media_assets" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "media_assets_tenant_isolation" ON "media_assets"
  FOR ALL TO learnloop_app
  USING ("institution_id" = public.current_institution_id())
  WITH CHECK ("institution_id" = public.current_institution_id());
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "media_assets" TO learnloop_app;
--> statement-breakpoint
ALTER TABLE "lessons" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "lessons" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "lessons_tenant_isolation" ON "lessons"
  FOR ALL TO learnloop_app
  USING ("institution_id" = public.current_institution_id())
  WITH CHECK ("institution_id" = public.current_institution_id());
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "lessons" TO learnloop_app;
--> statement-breakpoint
ALTER TABLE "media_renditions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "media_renditions" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "media_renditions_tenant_isolation" ON "media_renditions"
  FOR ALL TO learnloop_app
  USING ("institution_id" = public.current_institution_id())
  WITH CHECK ("institution_id" = public.current_institution_id());
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "media_renditions" TO learnloop_app;
--> statement-breakpoint
ALTER TABLE "transcode_chunks" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "transcode_chunks" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "transcode_chunks_tenant_isolation" ON "transcode_chunks"
  FOR ALL TO learnloop_app
  USING ("institution_id" = public.current_institution_id())
  WITH CHECK ("institution_id" = public.current_institution_id());
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "transcode_chunks" TO learnloop_app;
--> statement-breakpoint
ALTER TABLE "transcripts" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "transcripts" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "transcripts_tenant_isolation" ON "transcripts"
  FOR ALL TO learnloop_app
  USING ("institution_id" = public.current_institution_id())
  WITH CHECK ("institution_id" = public.current_institution_id());
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "transcripts" TO learnloop_app;

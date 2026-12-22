CREATE TABLE "exams" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"institution_id" uuid NOT NULL,
	"section_id" uuid NOT NULL,
	"title" text NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "grades" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"institution_id" uuid NOT NULL,
	"section_id" uuid NOT NULL,
	"student_user_id" uuid NOT NULL,
	"title" text NOT NULL,
	"score" integer NOT NULL,
	"max_score" integer NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"published_at" timestamp with time zone,
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "sections" ADD COLUMN "branch_id" uuid;--> statement-breakpoint
ALTER TABLE "exams" ADD CONSTRAINT "exams_institution_id_institutions_id_fk" FOREIGN KEY ("institution_id") REFERENCES "public"."institutions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "exams" ADD CONSTRAINT "exams_section_id_sections_id_fk" FOREIGN KEY ("section_id") REFERENCES "public"."sections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "exams" ADD CONSTRAINT "exams_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "grades" ADD CONSTRAINT "grades_institution_id_institutions_id_fk" FOREIGN KEY ("institution_id") REFERENCES "public"."institutions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "grades" ADD CONSTRAINT "grades_section_id_sections_id_fk" FOREIGN KEY ("section_id") REFERENCES "public"."sections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "grades" ADD CONSTRAINT "grades_student_user_id_users_id_fk" FOREIGN KEY ("student_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "grades" ADD CONSTRAINT "grades_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "exams_institution_section_idx" ON "exams" USING btree ("institution_id","section_id");--> statement-breakpoint
CREATE INDEX "exams_institution_window_idx" ON "exams" USING btree ("institution_id","starts_at","ends_at");--> statement-breakpoint
CREATE INDEX "grades_institution_section_idx" ON "grades" USING btree ("institution_id","section_id");--> statement-breakpoint
CREATE INDEX "grades_institution_student_idx" ON "grades" USING btree ("institution_id","student_user_id");--> statement-breakpoint
CREATE INDEX "grades_institution_published_idx" ON "grades" USING btree ("institution_id","published_at");--> statement-breakpoint
ALTER TABLE "sections" ADD CONSTRAINT "sections_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "sections_institution_branch_idx" ON "sections" USING btree ("institution_id","branch_id");
--> statement-breakpoint

-- =============================================================================
-- Phase 1, Step 4 — RLS for the assessment visibility tables used by the ABAC
-- fragments (FR-1.8/1.9). Tenant isolation mirrors every other tenant table;
-- finer-grained visibility (section, enrollment, guardian, publication time)
-- is enforced by PolicyService and visibleSectionsWhere/visibleGradesWhere.
-- =============================================================================

ALTER TABLE "exams" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "exams" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "exams_tenant_isolation" ON "exams"
  FOR ALL TO learnloop_app
  USING ("institution_id" = public.current_institution_id())
  WITH CHECK ("institution_id" = public.current_institution_id());
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "exams" TO learnloop_app;
--> statement-breakpoint

ALTER TABLE "grades" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "grades" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "grades_tenant_isolation" ON "grades"
  FOR ALL TO learnloop_app
  USING ("institution_id" = public.current_institution_id())
  WITH CHECK ("institution_id" = public.current_institution_id());
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "grades" TO learnloop_app;
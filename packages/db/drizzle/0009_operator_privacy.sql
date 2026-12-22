CREATE TABLE "audit_logs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"institution_id" uuid,
	"actor_user_id" uuid,
	"impersonated_user_id" uuid,
	"action" text NOT NULL,
	"entity_type" text,
	"entity_id" uuid,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"ip" text,
	"user_agent" text,
	"correlation_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "impersonation_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"institution_id" uuid NOT NULL,
	"impersonator_user_id" uuid NOT NULL,
	"target_user_id" uuid NOT NULL,
	"reason" text NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	"ip" text,
	"user_agent" text
);
--> statement-breakpoint
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_institution_id_institutions_id_fk" FOREIGN KEY ("institution_id") REFERENCES "public"."institutions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_impersonated_user_id_users_id_fk" FOREIGN KEY ("impersonated_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "impersonation_sessions" ADD CONSTRAINT "impersonation_sessions_institution_id_institutions_id_fk" FOREIGN KEY ("institution_id") REFERENCES "public"."institutions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "impersonation_sessions" ADD CONSTRAINT "impersonation_sessions_impersonator_user_id_users_id_fk" FOREIGN KEY ("impersonator_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "impersonation_sessions" ADD CONSTRAINT "impersonation_sessions_target_user_id_users_id_fk" FOREIGN KEY ("target_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "audit_logs_institution_created_idx" ON "audit_logs" USING btree ("institution_id","created_at");--> statement-breakpoint
CREATE INDEX "audit_logs_actor_created_idx" ON "audit_logs" USING btree ("actor_user_id","created_at");--> statement-breakpoint
CREATE INDEX "audit_logs_impersonated_created_idx" ON "audit_logs" USING btree ("impersonated_user_id","created_at");--> statement-breakpoint
CREATE INDEX "audit_logs_action_created_idx" ON "audit_logs" USING btree ("action","created_at");--> statement-breakpoint
CREATE INDEX "impersonation_sessions_institution_idx" ON "impersonation_sessions" USING btree ("institution_id");--> statement-breakpoint
CREATE INDEX "impersonation_sessions_impersonator_idx" ON "impersonation_sessions" USING btree ("impersonator_user_id");--> statement-breakpoint
CREATE INDEX "impersonation_sessions_target_idx" ON "impersonation_sessions" USING btree ("target_user_id");--> statement-breakpoint
CREATE INDEX "impersonation_sessions_expires_idx" ON "impersonation_sessions" USING btree ("expires_at");
--> statement-breakpoint

-- =============================================================================
-- Phase 1, Step 5 — Operator access, privacy and append-only audit (FR-1.11-1.13)
-- =============================================================================

-- 1. RLS: impersonation sessions are tenant-isolated like any other tenant table.
ALTER TABLE "impersonation_sessions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "impersonation_sessions" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "impersonation_sessions_tenant_isolation" ON "impersonation_sessions"
  FOR ALL TO learnloop_app
  USING ("institution_id" = public.current_institution_id())
  WITH CHECK ("institution_id" = public.current_institution_id());
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "impersonation_sessions" TO learnloop_app;
--> statement-breakpoint

-- 2. Append-only audit log. Rows are readable inside the active tenant or by
--    the involved identities; inserts are accepted for the active tenant (or as
--    a self-authored platform event). UPDATE/DELETE are revoked from the runtime
--    role so the API cannot rewrite history.
ALTER TABLE "audit_logs" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "audit_logs" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "audit_logs_select_scoped" ON "audit_logs"
  FOR SELECT TO learnloop_app
  USING (
    "institution_id" = public.current_institution_id()
    OR "actor_user_id" = public.current_user_id()
    OR "impersonated_user_id" = public.current_user_id()
  );
--> statement-breakpoint
CREATE POLICY "audit_logs_insert_scoped" ON "audit_logs"
  FOR INSERT TO learnloop_app
  WITH CHECK (
    ("institution_id" IS NOT NULL AND "institution_id" = public.current_institution_id())
    OR (
      "institution_id" IS NULL
      AND "actor_user_id" = public.current_user_id()
    )
  );
--> statement-breakpoint
REVOKE UPDATE, DELETE ON TABLE "audit_logs" FROM learnloop_app;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "audit_logs" TO learnloop_app;
--> statement-breakpoint

-- 3. Pre-auth user lookups now expose date_of_birth / guardian_consent_at so
--    login can enforce guardian consent for under-18 accounts (FR-1.13).
--    Changing the return type requires DROP + CREATE.
DROP FUNCTION IF EXISTS public.auth_find_user_by_email(text);
--> statement-breakpoint
CREATE FUNCTION public.auth_find_user_by_email(p_email text)
RETURNS TABLE (
  id uuid,
  email text,
  phone text,
  full_name text,
  password_hash text,
  is_platform_admin boolean,
  date_of_birth date,
  guardian_consent_at timestamptz,
  created_at timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT
    u.id,
    u.email,
    u.phone,
    u.full_name,
    u.password_hash,
    u.is_platform_admin,
    u.date_of_birth,
    u.guardian_consent_at,
    u.created_at
  FROM public.users u
  WHERE lower(u.email) = lower(trim(p_email))
  LIMIT 1
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.auth_find_user_by_email(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.auth_find_user_by_email(text) TO learnloop_app;
--> statement-breakpoint

DROP FUNCTION IF EXISTS public.auth_find_user_by_phone(text);
--> statement-breakpoint
CREATE FUNCTION public.auth_find_user_by_phone(p_phone text)
RETURNS TABLE (
  id uuid,
  email text,
  phone text,
  full_name text,
  password_hash text,
  is_platform_admin boolean,
  date_of_birth date,
  guardian_consent_at timestamptz,
  created_at timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT
    u.id,
    u.email,
    u.phone,
    u.full_name,
    u.password_hash,
    u.is_platform_admin,
    u.date_of_birth,
    u.guardian_consent_at,
    u.created_at
  FROM public.users u
  WHERE u.phone = trim(p_phone)
  LIMIT 1
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.auth_find_user_by_phone(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.auth_find_user_by_phone(text) TO learnloop_app;
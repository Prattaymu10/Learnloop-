-- =============================================================================
-- 0003_rls_and_app_role.sql
-- Phase 1, Step 1 — Row-Level Security baseline (FR-1.10, §3.3 rule 6)
--
--  * creates the non-superuser `learnloop_app` role used by the API runtime
--  * grants DML on all current and future tables in `public` to that role
--  * adds helpers current_institution_id() / current_user_id() reading the
--    transaction-local GUCs set by withTenant() / DatabaseService:
--        select set_config('app.institution_id', $1, true)
--        select set_config('app.user_id',        $2, true)
--  * enables RLS + policies on every table
--
-- The migration itself runs as the table owner (DATABASE_ADMIN_URL). The owner /
-- superuser bypasses RLS; the application must connect as `learnloop_app`.
-- =============================================================================

-- 1. Non-superuser application role -------------------------------------------
-- The role is created WITHOUT a password. `pnpm db:migrate` provisions the
-- password from APP_DB_PASSWORD (local dev default in .env.example; production
-- supplies a strong secret from its secret manager). No credential is ever
-- hardcoded in a migration.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'learnloop_app') THEN
    CREATE ROLE learnloop_app LOGIN
      NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;
--> statement-breakpoint

-- 2. Privileges ----------------------------------------------------------------
DO $$
BEGIN
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO learnloop_app', current_database());
END
$$;
--> statement-breakpoint

GRANT USAGE ON SCHEMA public TO learnloop_app;
--> statement-breakpoint

GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO learnloop_app;
--> statement-breakpoint

GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO learnloop_app;
--> statement-breakpoint

-- Future tables/sequences created by migrations (same owner role) are granted automatically.
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO learnloop_app;
--> statement-breakpoint

ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO learnloop_app;
--> statement-breakpoint

-- 3. Context helpers -----------------------------------------------------------
-- Both return NULL when the GUC is unset/empty, so policies fail closed (no rows).
CREATE OR REPLACE FUNCTION public.current_institution_id()
RETURNS uuid
LANGUAGE sql
STABLE
AS $$
  SELECT NULLIF(current_setting('app.institution_id', true), '')::uuid
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION public.current_user_id()
RETURNS uuid
LANGUAGE sql
STABLE
AS $$
  SELECT NULLIF(current_setting('app.user_id', true), '')::uuid
$$;
--> statement-breakpoint

-- 4. Tenant tables scoped directly by institution_id -----------------------------
ALTER TABLE "branches" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "branches_tenant_isolation" ON "branches"
  FOR ALL TO learnloop_app
  USING ("institution_id" = public.current_institution_id())
  WITH CHECK ("institution_id" = public.current_institution_id());
--> statement-breakpoint

ALTER TABLE "roles" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "roles_tenant_isolation" ON "roles"
  FOR ALL TO learnloop_app
  USING ("institution_id" = public.current_institution_id())
  WITH CHECK ("institution_id" = public.current_institution_id());
--> statement-breakpoint

ALTER TABLE "memberships" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "memberships_tenant_isolation" ON "memberships"
  FOR ALL TO learnloop_app
  USING ("institution_id" = public.current_institution_id())
  WITH CHECK ("institution_id" = public.current_institution_id());
--> statement-breakpoint

ALTER TABLE "guardian_links" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "guardian_links_tenant_isolation" ON "guardian_links"
  FOR ALL TO learnloop_app
  USING ("institution_id" = public.current_institution_id())
  WITH CHECK ("institution_id" = public.current_institution_id());
--> statement-breakpoint

ALTER TABLE "academic_sessions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "academic_sessions_tenant_isolation" ON "academic_sessions"
  FOR ALL TO learnloop_app
  USING ("institution_id" = public.current_institution_id())
  WITH CHECK ("institution_id" = public.current_institution_id());
--> statement-breakpoint

ALTER TABLE "calendar_days" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "calendar_days_tenant_isolation" ON "calendar_days"
  FOR ALL TO learnloop_app
  USING ("institution_id" = public.current_institution_id())
  WITH CHECK ("institution_id" = public.current_institution_id());
--> statement-breakpoint

ALTER TABLE "courses" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "courses_tenant_isolation" ON "courses"
  FOR ALL TO learnloop_app
  USING ("institution_id" = public.current_institution_id())
  WITH CHECK ("institution_id" = public.current_institution_id());
--> statement-breakpoint

ALTER TABLE "sections" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "sections_tenant_isolation" ON "sections"
  FOR ALL TO learnloop_app
  USING ("institution_id" = public.current_institution_id())
  WITH CHECK ("institution_id" = public.current_institution_id());
--> statement-breakpoint

ALTER TABLE "section_staff" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "section_staff_tenant_isolation" ON "section_staff"
  FOR ALL TO learnloop_app
  USING ("institution_id" = public.current_institution_id())
  WITH CHECK ("institution_id" = public.current_institution_id());
--> statement-breakpoint

ALTER TABLE "enrollments" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "enrollments_tenant_isolation" ON "enrollments"
  FOR ALL TO learnloop_app
  USING ("institution_id" = public.current_institution_id())
  WITH CHECK ("institution_id" = public.current_institution_id());
--> statement-breakpoint

ALTER TABLE "guardian_invites" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "guardian_invites_tenant_isolation" ON "guardian_invites"
  FOR ALL TO learnloop_app
  USING ("institution_id" = public.current_institution_id())
  WITH CHECK ("institution_id" = public.current_institution_id());
--> statement-breakpoint

-- 5. institutions: the tenant root (its id IS the institution id) ----------------
ALTER TABLE "institutions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "institutions_tenant_isolation" ON "institutions"
  FOR ALL TO learnloop_app
  USING ("id" = public.current_institution_id())
  WITH CHECK ("id" = public.current_institution_id());
--> statement-breakpoint

-- 6. role_permissions: scoped through the owning role -----------------------------
ALTER TABLE "role_permissions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "role_permissions_tenant_isolation" ON "role_permissions"
  FOR ALL TO learnloop_app
  USING (
    EXISTS (
      SELECT 1 FROM "roles" r
      WHERE r."id" = "role_permissions"."role_id"
        AND r."institution_id" = public.current_institution_id()
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM "roles" r
      WHERE r."id" = "role_permissions"."role_id"
        AND r."institution_id" = public.current_institution_id()
    )
  );
--> statement-breakpoint

-- 7. permissions: global read-only catalogue --------------------------------------
ALTER TABLE "permissions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "permissions_read_all" ON "permissions"
  FOR SELECT TO learnloop_app
  USING (true);
--> statement-breakpoint

-- 8. users: global identities, visible when self or sharing the active institution -
-- Pre-auth lookups (login by email/phone) cannot see rows here and go through
-- narrow SECURITY DEFINER functions added with the auth flows in Step 2.
ALTER TABLE "users" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "users_select_self_or_same_institution" ON "users"
  FOR SELECT TO learnloop_app
  USING (
    "id" = public.current_user_id()
    OR EXISTS (
      SELECT 1 FROM "memberships" m
      WHERE m."user_id" = "users"."id"
        AND m."institution_id" = public.current_institution_id()
    )
  );
--> statement-breakpoint
-- Signup generates the user id up front and sets app.user_id before INSERT.
CREATE POLICY "users_insert_self" ON "users"
  FOR INSERT TO learnloop_app
  WITH CHECK ("id" = public.current_user_id());
--> statement-breakpoint
-- Self-service profile updates. Privilege columns (is_platform_admin) must never
-- be written from user-controlled input — enforced by the API layer in Step 2.
CREATE POLICY "users_update_self" ON "users"
  FOR UPDATE TO learnloop_app
  USING ("id" = public.current_user_id())
  WITH CHECK ("id" = public.current_user_id());
--> statement-breakpoint

-- 9. Auth tables (user-scoped) ------------------------------------------------------
ALTER TABLE "refresh_tokens" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "refresh_tokens_user_isolation" ON "refresh_tokens"
  FOR ALL TO learnloop_app
  USING ("user_id" = public.current_user_id())
  WITH CHECK ("user_id" = public.current_user_id());
--> statement-breakpoint

ALTER TABLE "totp_secrets" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "totp_secrets_user_isolation" ON "totp_secrets"
  FOR ALL TO learnloop_app
  USING ("user_id" = public.current_user_id())
  WITH CHECK ("user_id" = public.current_user_id());
--> statement-breakpoint

-- OTP codes are only touched before authentication (send/verify), so the app role
-- gets NO direct access. Step 2 exposes narrow SECURITY DEFINER functions
-- (auth_create_otp / auth_verify_otp) owned by the table owner for this table.
ALTER TABLE "otp_codes" ENABLE ROW LEVEL SECURITY;

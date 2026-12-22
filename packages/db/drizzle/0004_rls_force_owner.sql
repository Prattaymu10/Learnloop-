-- =============================================================================
-- 0004_rls_force_owner.sql
-- Phase 1, Step 1 — FORCE ROW LEVEL SECURITY on every table that has RLS enabled.
--
-- Without FORCE, the table owner bypasses RLS. With FORCE, even the owner is
-- subject to the policies (superusers and BYPASSRLS roles still bypass, which
-- is why migrations/seeds keep using DATABASE_ADMIN_URL and never run inside the
-- API process).
-- =============================================================================

ALTER TABLE "institutions" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "branches" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "users" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "roles" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "permissions" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "role_permissions" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "memberships" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "guardian_links" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "academic_sessions" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "calendar_days" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "courses" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "sections" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "section_staff" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "enrollments" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "refresh_tokens" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "otp_codes" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "totp_secrets" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "guardian_invites" FORCE ROW LEVEL SECURITY;

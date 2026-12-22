CREATE TABLE "student_link_codes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"institution_id" uuid NOT NULL,
	"student_user_id" uuid NOT NULL,
	"code_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_by_user_id" uuid,
	"rotated_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "enrollments" ADD COLUMN "roll_number" text;--> statement-breakpoint
ALTER TABLE "refresh_tokens" ADD COLUMN "active_institution_id" uuid;--> statement-breakpoint
ALTER TABLE "student_link_codes" ADD CONSTRAINT "student_link_codes_institution_id_institutions_id_fk" FOREIGN KEY ("institution_id") REFERENCES "public"."institutions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "student_link_codes" ADD CONSTRAINT "student_link_codes_student_user_id_users_id_fk" FOREIGN KEY ("student_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "student_link_codes" ADD CONSTRAINT "student_link_codes_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "student_link_codes_student_uq" ON "student_link_codes" USING btree ("student_user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "student_link_codes_code_hash_uq" ON "student_link_codes" USING btree ("code_hash");--> statement-breakpoint
CREATE INDEX "student_link_codes_institution_idx" ON "student_link_codes" USING btree ("institution_id");--> statement-breakpoint
ALTER TABLE "refresh_tokens" ADD CONSTRAINT "refresh_tokens_active_institution_id_institutions_id_fk" FOREIGN KEY ("active_institution_id") REFERENCES "public"."institutions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "enrollments_institution_roll_uq" ON "enrollments" USING btree ("institution_id","roll_number");
--> statement-breakpoint

-- =============================================================================
-- Phase 1, Step 3 — RLS for student_link_codes, idempotency keys and the
-- narrow SECURITY DEFINER functions used by guardian linking (FR-1.4–1.6).
-- =============================================================================

ALTER TABLE "student_link_codes" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "student_link_codes" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "student_link_codes_tenant_isolation" ON "student_link_codes"
  FOR ALL TO learnloop_app
  USING ("institution_id" = public.current_institution_id())
  WITH CHECK ("institution_id" = public.current_institution_id());
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "student_link_codes" TO learnloop_app;
--> statement-breakpoint

-- One pending (unaccepted) guardian invite per student + guardian phone; keeps
-- bulk onboarding idempotent on re-upload.
CREATE UNIQUE INDEX "guardian_invites_pending_uq"
  ON "guardian_invites" ("institution_id", "student_user_id", "guardian_phone")
  WHERE "accepted_at" IS NULL;
--> statement-breakpoint

-- Refresh rotation now carries the active institution claim (FR-1.4).
CREATE OR REPLACE FUNCTION public.auth_rotate_refresh_token(
  p_token_hash text,
  p_new_token_hash text,
  p_new_expires_at timestamptz,
  p_user_agent text,
  p_ip text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_token public.refresh_tokens%ROWTYPE;
  v_new_id uuid;
BEGIN
  SELECT * INTO v_token
    FROM public.refresh_tokens
    WHERE token_hash = p_token_hash
    FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'invalid');
  END IF;

  IF v_token.revoked_at IS NOT NULL OR v_token.rotated_at IS NOT NULL THEN
    UPDATE public.refresh_tokens
      SET revoked_at = COALESCE(revoked_at, now())
      WHERE family_id = v_token.family_id
        AND revoked_at IS NULL;
    RETURN jsonb_build_object('status', 'reuse');
  END IF;

  IF v_token.expires_at <= now() THEN
    UPDATE public.refresh_tokens
      SET revoked_at = now()
      WHERE id = v_token.id;
    RETURN jsonb_build_object('status', 'expired');
  END IF;

  INSERT INTO public.refresh_tokens
      (user_id, family_id, token_hash, expires_at, user_agent, ip, active_institution_id)
    VALUES
      (v_token.user_id, v_token.family_id, p_new_token_hash, p_new_expires_at, p_user_agent, p_ip, v_token.active_institution_id)
    RETURNING id INTO v_new_id;

  UPDATE public.refresh_tokens
    SET rotated_at = now(), replaced_by_id = v_new_id
    WHERE id = v_token.id;

  RETURN jsonb_build_object(
    'status', 'ok',
    'user_id', v_token.user_id,
    'family_id', v_token.family_id,
    'token_id', v_new_id,
    'active_institution_id', v_token.active_institution_id
  );
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.auth_rotate_refresh_token(text, text, timestamptz, text, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.auth_rotate_refresh_token(text, text, timestamptz, text, text) TO learnloop_app;
--> statement-breakpoint

-- Institutions the current authenticated user belongs to (FR-1.4 switcher).
-- Derives the user from app.user_id; takes no user parameter so it cannot be
-- used to enumerate another account's memberships.
CREATE OR REPLACE FUNCTION public.auth_list_my_institutions()
RETURNS TABLE (
  institution_id uuid,
  institution_name text,
  institution_slug text,
  institution_timezone text,
  institution_plan text,
  require_admin_2fa boolean,
  role_key text,
  membership_status text,
  branch_scope uuid[]
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT i.id,
         i.name,
         i.slug,
         i.timezone,
         i.plan,
         i.require_admin_2fa,
         r.key,
         m.status,
         m.branch_scope
  FROM public.memberships m
  JOIN public.institutions i ON i.id = m.institution_id
  JOIN public.roles r ON r.id = m.role_id
  WHERE m.user_id = public.current_user_id()
  ORDER BY i.name, i.id
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.auth_list_my_institutions() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.auth_list_my_institutions() TO learnloop_app;
--> statement-breakpoint

-- FR-1.6: redeem a per-student guardian link code. The guardian is derived from
-- app.user_id; the code is looked up by HMAC hash. On success the guardian gets
-- an active 'parent' membership (if they had none) and a guardian_links row.
CREATE OR REPLACE FUNCTION public.guardian_redeem_student_code(p_code_hash text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_guardian uuid := public.current_user_id();
  v_code public.student_link_codes%ROWTYPE;
  v_role_id uuid;
  v_membership public.memberships%ROWTYPE;
  v_student_name text;
  v_institution_name text;
  v_institution_slug text;
  v_link_id uuid;
BEGIN
  IF v_guardian IS NULL THEN
    RETURN jsonb_build_object('status', 'unauthenticated');
  END IF;

  SELECT * INTO v_code
    FROM public.student_link_codes
    WHERE code_hash = p_code_hash
    FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'invalid');
  END IF;
  IF v_code.expires_at <= now() THEN
    RETURN jsonb_build_object('status', 'expired');
  END IF;
  IF v_code.student_user_id = v_guardian THEN
    RETURN jsonb_build_object('status', 'self');
  END IF;

  SELECT * INTO v_membership
    FROM public.memberships
    WHERE institution_id = v_code.institution_id
      AND user_id = v_guardian;

  IF v_membership.id IS NOT NULL AND v_membership.status <> 'active' THEN
    RETURN jsonb_build_object('status', 'membership_inactive');
  END IF;

  IF v_membership.id IS NULL THEN
    SELECT id INTO v_role_id
      FROM public.roles
      WHERE institution_id = v_code.institution_id AND key = 'parent'
      LIMIT 1;
    IF v_role_id IS NULL THEN
      RETURN jsonb_build_object('status', 'invalid');
    END IF;
    INSERT INTO public.memberships (institution_id, user_id, role_id, status)
      VALUES (v_code.institution_id, v_guardian, v_role_id, 'active');
  END IF;

  INSERT INTO public.guardian_links
      (institution_id, guardian_user_id, student_user_id, relationship, status)
    VALUES (v_code.institution_id, v_guardian, v_code.student_user_id, 'guardian', 'active')
    ON CONFLICT (guardian_user_id, student_user_id)
    DO UPDATE SET status = 'active', institution_id = EXCLUDED.institution_id
    RETURNING id INTO v_link_id;

  SELECT full_name INTO v_student_name
    FROM public.users WHERE id = v_code.student_user_id;
  SELECT name, slug INTO v_institution_name, v_institution_slug
    FROM public.institutions WHERE id = v_code.institution_id;

  RETURN jsonb_build_object(
    'status', 'ok',
    'institution_id', v_code.institution_id,
    'institution_name', v_institution_name,
    'institution_slug', v_institution_slug,
    'student_user_id', v_code.student_user_id,
    'student_name', v_student_name,
    'link_id', v_link_id
  );
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.guardian_redeem_student_code(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.guardian_redeem_student_code(text) TO learnloop_app;
--> statement-breakpoint

-- FR-1.6: accept an SMS guardian invite. The authenticated guardian's own phone
-- must equal the invited phone; the code is matched by HMAC hash. Creates the
-- parent membership and guardian link, and marks the invite accepted once.
CREATE OR REPLACE FUNCTION public.guardian_accept_invite(
  p_guardian_phone text,
  p_code_hash text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_guardian uuid := public.current_user_id();
  v_user public.users%ROWTYPE;
  v_invite public.guardian_invites%ROWTYPE;
  v_role_id uuid;
  v_membership public.memberships%ROWTYPE;
  v_student_name text;
  v_institution_name text;
  v_institution_slug text;
  v_link_id uuid;
BEGIN
  IF v_guardian IS NULL THEN
    RETURN jsonb_build_object('status', 'unauthenticated');
  END IF;

  SELECT * INTO v_user FROM public.users WHERE id = v_guardian;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'invalid');
  END IF;
  IF v_user.phone IS NULL OR v_user.phone <> trim(p_guardian_phone) THEN
    RETURN jsonb_build_object('status', 'phone_mismatch');
  END IF;

  SELECT * INTO v_invite
    FROM public.guardian_invites
    WHERE guardian_phone = trim(p_guardian_phone)
      AND code_hash = p_code_hash
    ORDER BY created_at DESC
    LIMIT 1
    FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'invalid');
  END IF;
  IF v_invite.accepted_at IS NOT NULL THEN
    RETURN jsonb_build_object('status', 'already_accepted');
  END IF;
  IF v_invite.expires_at <= now() THEN
    RETURN jsonb_build_object('status', 'expired');
  END IF;
  IF v_invite.student_user_id = v_guardian THEN
    RETURN jsonb_build_object('status', 'self');
  END IF;

  SELECT * INTO v_membership
    FROM public.memberships
    WHERE institution_id = v_invite.institution_id
      AND user_id = v_guardian;

  IF v_membership.id IS NOT NULL AND v_membership.status <> 'active' THEN
    RETURN jsonb_build_object('status', 'membership_inactive');
  END IF;

  IF v_membership.id IS NULL THEN
    SELECT id INTO v_role_id
      FROM public.roles
      WHERE institution_id = v_invite.institution_id AND key = 'parent'
      LIMIT 1;
    IF v_role_id IS NULL THEN
      RETURN jsonb_build_object('status', 'invalid');
    END IF;
    INSERT INTO public.memberships (institution_id, user_id, role_id, status)
      VALUES (v_invite.institution_id, v_guardian, v_role_id, 'active');
  END IF;

  INSERT INTO public.guardian_links
      (institution_id, guardian_user_id, student_user_id, relationship, status)
    VALUES (v_invite.institution_id, v_guardian, v_invite.student_user_id, 'guardian', 'active')
    ON CONFLICT (guardian_user_id, student_user_id)
    DO UPDATE SET status = 'active', institution_id = EXCLUDED.institution_id
    RETURNING id INTO v_link_id;

  UPDATE public.guardian_invites
    SET accepted_at = now(), accepted_by_user_id = v_guardian
    WHERE id = v_invite.id;

  SELECT full_name INTO v_student_name
    FROM public.users WHERE id = v_invite.student_user_id;
  SELECT name, slug INTO v_institution_name, v_institution_slug
    FROM public.institutions WHERE id = v_invite.institution_id;

  RETURN jsonb_build_object(
    'status', 'ok',
    'invite_id', v_invite.id,
    'institution_id', v_invite.institution_id,
    'institution_name', v_institution_name,
    'institution_slug', v_institution_slug,
    'student_user_id', v_invite.student_user_id,
    'student_name', v_student_name,
    'link_id', v_link_id
  );
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.guardian_accept_invite(text, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.guardian_accept_invite(text, text) TO learnloop_app;
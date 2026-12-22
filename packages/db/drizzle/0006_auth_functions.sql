-- =============================================================================
-- 0006_auth_functions.sql
-- Phase 1, Step 2 — narrow SECURITY DEFINER functions for flows that happen
-- before a user is authenticated and therefore cannot satisfy the RLS policies
-- on `users`, `otp_codes` or `refresh_tokens` (ADR-0003).
--
-- Security rules for every function below:
--   * owned by the migration runner (table owner), SECURITY DEFINER
--   * SET search_path = public, pg_temp (prevents search-path hijacking)
--   * EXECUTE revoked from PUBLIC, granted only to learnloop_app
--   * exposes the minimum columns / operations required by one auth flow
-- =============================================================================

-- 1. Pre-auth user lookups by email / phone -------------------------------------
CREATE OR REPLACE FUNCTION public.auth_find_user_by_email(p_email text)
RETURNS TABLE (
  id uuid,
  email text,
  phone text,
  full_name text,
  password_hash text,
  is_platform_admin boolean,
  created_at timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT u.id, u.email, u.phone, u.full_name, u.password_hash, u.is_platform_admin, u.created_at
  FROM public.users u
  WHERE lower(u.email) = lower(trim(p_email))
  LIMIT 1
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.auth_find_user_by_email(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.auth_find_user_by_email(text) TO learnloop_app;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION public.auth_find_user_by_phone(p_phone text)
RETURNS TABLE (
  id uuid,
  email text,
  phone text,
  full_name text,
  password_hash text,
  is_platform_admin boolean,
  created_at timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT u.id, u.email, u.phone, u.full_name, u.password_hash, u.is_platform_admin, u.created_at
  FROM public.users u
  WHERE u.phone = trim(p_phone)
  LIMIT 1
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.auth_find_user_by_phone(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.auth_find_user_by_phone(text) TO learnloop_app;
--> statement-breakpoint

-- 2. OTP create / verify (FR-1.1) -------------------------------------------------
-- Invalidates any previous unconsumed OTP for the same phone + purpose so only
-- the newest code can be verified.
CREATE OR REPLACE FUNCTION public.auth_create_otp(
  p_phone text,
  p_purpose text,
  p_code_hash text,
  p_expires_at timestamptz,
  p_request_ip text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_id uuid;
BEGIN
  IF p_purpose NOT IN ('login', 'guardian_link') THEN
    RAISE EXCEPTION 'invalid otp purpose: %', p_purpose USING ERRCODE = '22023';
  END IF;

  UPDATE public.otp_codes
    SET consumed_at = now()
    WHERE phone = p_phone
      AND purpose = p_purpose
      AND consumed_at IS NULL;

  INSERT INTO public.otp_codes (phone, purpose, code_hash, expires_at, request_ip)
    VALUES (p_phone, p_purpose, p_code_hash, p_expires_at, p_request_ip)
    RETURNING id INTO v_id;

  RETURN v_id;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.auth_create_otp(text, text, text, timestamptz, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.auth_create_otp(text, text, text, timestamptz, text) TO learnloop_app;
--> statement-breakpoint

-- Returns one of: 'ok' | 'invalid' | 'locked' | 'expired' | 'missing'.
-- Each attempt increments `attempts`; reaching max_attempts locks the code.
CREATE OR REPLACE FUNCTION public.auth_verify_otp(
  p_phone text,
  p_purpose text,
  p_code_hash text
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_otp public.otp_codes%ROWTYPE;
  v_next_attempts integer;
BEGIN
  SELECT * INTO v_otp
    FROM public.otp_codes
    WHERE phone = p_phone
      AND purpose = p_purpose
      AND consumed_at IS NULL
    ORDER BY created_at DESC
    LIMIT 1
    FOR UPDATE;

  IF NOT FOUND THEN
    RETURN 'missing';
  END IF;

  IF v_otp.expires_at <= now() THEN
    RETURN 'expired';
  END IF;

  IF v_otp.attempts >= v_otp.max_attempts THEN
    RETURN 'locked';
  END IF;

  v_next_attempts := v_otp.attempts + 1;

  IF v_otp.code_hash = p_code_hash THEN
    UPDATE public.otp_codes
      SET consumed_at = now(), attempts = v_next_attempts
      WHERE id = v_otp.id;
    RETURN 'ok';
  END IF;

  UPDATE public.otp_codes
    SET attempts = v_next_attempts
    WHERE id = v_otp.id;

  IF v_next_attempts >= v_otp.max_attempts THEN
    RETURN 'locked';
  END IF;
  RETURN 'invalid';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.auth_verify_otp(text, text, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.auth_verify_otp(text, text, text) TO learnloop_app;
--> statement-breakpoint

-- 3. Refresh token rotation with family-based reuse detection (FR-1.2) -------------
-- Returns status 'ok' | 'invalid' | 'expired' | 'reuse'. When a token that was
-- already rotated or revoked is presented again, the whole family is revoked.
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

  INSERT INTO public.refresh_tokens (user_id, family_id, token_hash, expires_at, user_agent, ip)
    VALUES (v_token.user_id, v_token.family_id, p_new_token_hash, p_new_expires_at, p_user_agent, p_ip)
    RETURNING id INTO v_new_id;

  UPDATE public.refresh_tokens
    SET rotated_at = now(), replaced_by_id = v_new_id
    WHERE id = v_token.id;

  RETURN jsonb_build_object(
    'status', 'ok',
    'user_id', v_token.user_id,
    'family_id', v_token.family_id,
    'token_id', v_new_id
  );
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.auth_rotate_refresh_token(text, text, timestamptz, text, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.auth_rotate_refresh_token(text, text, timestamptz, text, text) TO learnloop_app;
--> statement-breakpoint

-- 4. Logout: revoke every token in the family --------------------------------------
CREATE OR REPLACE FUNCTION public.auth_revoke_refresh_family(p_token_hash text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_token public.refresh_tokens%ROWTYPE;
BEGIN
  SELECT * INTO v_token
    FROM public.refresh_tokens
    WHERE token_hash = p_token_hash
    FOR UPDATE;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  UPDATE public.refresh_tokens
    SET revoked_at = COALESCE(revoked_at, now())
    WHERE family_id = v_token.family_id
      AND revoked_at IS NULL;

  RETURN true;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.auth_revoke_refresh_family(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.auth_revoke_refresh_family(text) TO learnloop_app;

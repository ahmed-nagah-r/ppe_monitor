-- 0000_baseline.sql
-- Core schema that predates the numbered migrations (formerly created by hand
-- in Supabase). Shapes match the state that 0001..0014 expect, so on a fresh
-- database the runner applies this first and every later migration lands on
-- top of it unchanged.
--
-- Idempotent by construction: every statement is CREATE ... IF NOT EXISTS or
-- CREATE OR REPLACE. On databases where 0001..0014 were already recorded this
-- file is applied once more and is a no-op.
--
-- Supabase-only objects (auth/storage schemas, anon/authenticated/service_role
-- grants, RLS policies) are intentionally absent.

CREATE TABLE IF NOT EXISTS public."user" (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  full_name VARCHAR(120) NOT NULL,
  email VARCHAR(255) NOT NULL,
  password_hash TEXT NOT NULL,
  role VARCHAR(20) NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  force_password_change BOOLEAN NOT NULL DEFAULT false,
  email_verified BOOLEAN NOT NULL DEFAULT false,
  email_verification_token_hash TEXT,
  email_verification_expires_at TIMESTAMPTZ,
  CONSTRAINT user_email_key UNIQUE (email),
  CONSTRAINT user_role_check CHECK (role IN ('admin', 'supervisor'))
);

CREATE TABLE IF NOT EXISTS public.password_reset_token (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES public."user"(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.zone (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name VARCHAR(100) NOT NULL,
  location VARCHAR(255),
  description TEXT,
  is_active BOOLEAN NOT NULL DEFAULT true,
  required_ppe TEXT[] NOT NULL DEFAULT '{}',
  CONSTRAINT zone_name_unique UNIQUE (name)
);

CREATE TABLE IF NOT EXISTS public.camera (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  zone_id UUID REFERENCES public.zone(id) ON DELETE RESTRICT,
  name VARCHAR(100) NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'active',
  rtsp_url TEXT,
  inference_fps SMALLINT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT camera_zone_name_unique UNIQUE (zone_id, name),
  CONSTRAINT camera_status_check CHECK (status IN ('active', 'inactive', 'maintenance')),
  CONSTRAINT camera_inference_fps_check CHECK (inference_fps BETWEEN 1 AND 5)
);

CREATE TABLE IF NOT EXISTS public.violation (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  camera_id UUID REFERENCES public.camera(id) ON DELETE RESTRICT,
  snapshot_url TEXT,
  zone_id UUID REFERENCES public.zone(id) ON DELETE SET NULL,
  missing_ppe TEXT[] NOT NULL DEFAULT '{}',
  snapshot_locked BOOLEAN NOT NULL DEFAULT false,
  confidence NUMERIC(4,3),
  detected_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at TIMESTAMPTZ,
  resolved_by UUID REFERENCES public."user"(id),
  snapshot_expires_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS public.alert_webhook (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name VARCHAR(120) NOT NULL,
  url TEXT NOT NULL,
  secret TEXT,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION public.set_violation_snapshot_expires_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  NEW.snapshot_expires_at := NEW.detected_at + INTERVAL '90 days';
  RETURN NEW;
END;
$$;

CREATE OR REPLACE TRIGGER trg_violation_snapshot_expires_at
BEFORE INSERT OR UPDATE OF detected_at
ON public.violation
FOR EACH ROW
EXECUTE FUNCTION public.set_violation_snapshot_expires_at();

CREATE INDEX IF NOT EXISTS idx_user_role ON public."user" (role);
CREATE INDEX IF NOT EXISTS idx_password_reset_token_user ON public.password_reset_token (user_id);
CREATE INDEX IF NOT EXISTS idx_password_reset_token_hash ON public.password_reset_token (token_hash);
CREATE INDEX IF NOT EXISTS idx_camera_zone ON public.camera (zone_id);
CREATE INDEX IF NOT EXISTS idx_violation_camera ON public.violation (camera_id);
CREATE INDEX IF NOT EXISTS idx_violation_zone ON public.violation (zone_id);
CREATE INDEX IF NOT EXISTS idx_violation_detected ON public.violation (detected_at DESC);
CREATE INDEX IF NOT EXISTS idx_violation_expires
  ON public.violation (snapshot_expires_at)
  WHERE snapshot_url IS NOT NULL AND snapshot_locked = false;

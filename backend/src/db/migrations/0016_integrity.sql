-- 0016_integrity.sql
-- Referential integrity, user constraints, updated_at bookkeeping, and nullable
-- media columns so retention can prune evidence without violating CHECKs.

-- 1) Clear dangling user references before adding foreign keys.
UPDATE public.violation_session vs
SET resolved_by = NULL
WHERE resolved_by IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM public."user" u WHERE u.id = vs.resolved_by);

UPDATE public.system_setting ss
SET updated_by = NULL
WHERE updated_by IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM public."user" u WHERE u.id = ss.updated_by);

UPDATE public.violation v
SET resolved_by = NULL
WHERE resolved_by IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM public."user" u WHERE u.id = v.resolved_by);

-- 2) Foreign keys to "user" that survive user deletion.
ALTER TABLE public.violation DROP CONSTRAINT IF EXISTS violation_resolved_by_fkey;
ALTER TABLE public.violation
  ADD CONSTRAINT violation_resolved_by_fkey
  FOREIGN KEY (resolved_by) REFERENCES public."user"(id) ON DELETE SET NULL;

ALTER TABLE public.violation_session DROP CONSTRAINT IF EXISTS violation_session_resolved_by_fkey;
ALTER TABLE public.violation_session
  ADD CONSTRAINT violation_session_resolved_by_fkey
  FOREIGN KEY (resolved_by) REFERENCES public."user"(id) ON DELETE SET NULL;

ALTER TABLE public.system_setting DROP CONSTRAINT IF EXISTS system_setting_updated_by_fkey;
ALTER TABLE public.system_setting
  ADD CONSTRAINT system_setting_updated_by_fkey
  FOREIGN KEY (updated_by) REFERENCES public."user"(id) ON DELETE SET NULL;

-- 3) User constraints. Erased accounts use erased-<id>@invalid, so the format
--    check only requires local@domain without a dot in the domain.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'user_role_check' AND conrelid = 'public."user"'::regclass
  ) THEN
    ALTER TABLE public."user"
      ADD CONSTRAINT user_role_check CHECK (role IN ('admin', 'supervisor'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'user_email_format_check' AND conrelid = 'public."user"'::regclass
  ) THEN
    ALTER TABLE public."user"
      ADD CONSTRAINT user_email_format_check
      CHECK (email ~ '^[^@[:space:]]+@[^@[:space:]]+$') NOT VALID;
  END IF;
END
$$;

DO $$
BEGIN
  ALTER TABLE public."user" VALIDATE CONSTRAINT user_email_format_check;
EXCEPTION WHEN check_violation THEN
  RAISE WARNING 'user_email_format_check left NOT VALID: existing rows have malformed emails';
END
$$;

ALTER TABLE public."user" ALTER COLUMN role SET NOT NULL;
ALTER TABLE public."user" ALTER COLUMN email SET NOT NULL;
-- Erasure removes the credential entirely.
ALTER TABLE public."user" ALTER COLUMN password_hash DROP NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS user_email_lower_uidx ON public."user" (lower(email));

-- 4) updated_at columns and triggers.
CREATE OR REPLACE FUNCTION public.set_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

ALTER TABLE public."user" ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE public.zone ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE public.camera ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE public.alert_webhook ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

CREATE OR REPLACE TRIGGER trg_user_updated_at
  BEFORE UPDATE ON public."user"
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
CREATE OR REPLACE TRIGGER trg_zone_updated_at
  BEFORE UPDATE ON public.zone
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
CREATE OR REPLACE TRIGGER trg_camera_updated_at
  BEFORE UPDATE ON public.camera
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
CREATE OR REPLACE TRIGGER trg_alert_webhook_updated_at
  BEFORE UPDATE ON public.alert_webhook
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
CREATE OR REPLACE TRIGGER trg_system_setting_updated_at
  BEFORE UPDATE ON public.system_setting
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- 5) Media columns become nullable so retention can prune them.
ALTER TABLE public.violation DROP CONSTRAINT IF EXISTS violation_snapshot_required;
ALTER TABLE public.violation_event ALTER COLUMN snapshot_url DROP NOT NULL;

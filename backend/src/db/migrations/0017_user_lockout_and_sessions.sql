-- 0017_user_lockout_and_sessions.sql
-- Account lockout after repeated failed logins, server-side JWT revocation
-- (tokens issued before sessions_revoked_at are rejected), and erasure marker.

ALTER TABLE public."user"
  ADD COLUMN IF NOT EXISTS failed_login_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS locked_until TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS sessions_revoked_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS erased_at TIMESTAMPTZ;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'user_failed_login_count_nonneg' AND conrelid = 'public."user"'::regclass
  ) THEN
    ALTER TABLE public."user"
      ADD CONSTRAINT user_failed_login_count_nonneg CHECK (failed_login_count >= 0);
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS user_sessions_revoked_idx
  ON public."user" (sessions_revoked_at)
  WHERE sessions_revoked_at IS NOT NULL;

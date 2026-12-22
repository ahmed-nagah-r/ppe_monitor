-- 0018_audit_log.sql
-- Insert-only audit trail. Rows cannot be edited; the only permitted UPDATEs
-- null out actor_user_id (FK cascade on user delete) or ip (GDPR erasure).
-- DELETE is refused unless the session sets ppe.audit_purge = 'on' (retention job only).

CREATE TABLE IF NOT EXISTS public.audit_log (
  id BIGSERIAL PRIMARY KEY,
  at TIMESTAMPTZ NOT NULL DEFAULT now(),
  actor_user_id UUID REFERENCES public."user"(id) ON DELETE SET NULL,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('user', 'service', 'system', 'anonymous')),
  action TEXT NOT NULL,
  target_type TEXT,
  target_id TEXT,
  ip TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS audit_log_at_idx ON public.audit_log (at DESC);
CREATE INDEX IF NOT EXISTS audit_log_actor_idx ON public.audit_log (actor_user_id, at DESC)
  WHERE actor_user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS audit_log_action_idx ON public.audit_log (action, at DESC);
CREATE INDEX IF NOT EXISTS audit_log_target_idx ON public.audit_log (target_type, target_id);

CREATE OR REPLACE FUNCTION public.audit_log_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF current_setting('ppe.audit_purge', true) = 'on' THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'audit_log is insert-only';
  END IF;

  IF (NEW.id, NEW.at, NEW.actor_type, NEW.action, NEW.target_type, NEW.target_id, NEW.metadata)
       IS NOT DISTINCT FROM
     (OLD.id, OLD.at, OLD.actor_type, OLD.action, OLD.target_type, OLD.target_id, OLD.metadata)
     AND (NEW.actor_user_id IS NULL OR NEW.actor_user_id IS NOT DISTINCT FROM OLD.actor_user_id)
     AND (NEW.ip IS NULL OR NEW.ip IS NOT DISTINCT FROM OLD.ip)
  THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'audit_log is insert-only';
END;
$$;

CREATE OR REPLACE TRIGGER trg_audit_log_guard
  BEFORE UPDATE OR DELETE ON public.audit_log
  FOR EACH ROW EXECUTE FUNCTION public.audit_log_guard();

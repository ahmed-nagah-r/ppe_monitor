-- 0015_drop_supabase_rls.sql
-- The database is now a private Postgres container reached only by the backend
-- pool. The deny-all RLS policies existed to keep Supabase PostgREST roles
-- (anon/authenticated) away from public tables; they have no purpose here.

DROP POLICY IF EXISTS service_heartbeat_deny_all ON public.service_heartbeat;
DROP POLICY IF EXISTS migrations_deny_all ON public._migrations;
DROP POLICY IF EXISTS system_setting_deny_all ON public.system_setting;
DROP POLICY IF EXISTS violation_session_deny_all ON public.violation_session;
DROP POLICY IF EXISTS violation_event_deny_all ON public.violation_event;

DROP POLICY IF EXISTS deny_public_user_access ON public."user";
DROP POLICY IF EXISTS deny_public_password_reset_token_access ON public.password_reset_token;
DROP POLICY IF EXISTS deny_public_zone_access ON public.zone;
DROP POLICY IF EXISTS deny_public_camera_access ON public.camera;
DROP POLICY IF EXISTS deny_public_violation_access ON public.violation;
DROP POLICY IF EXISTS deny_public_alert_webhook_access ON public.alert_webhook;

ALTER TABLE IF EXISTS public._migrations DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.service_heartbeat DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.system_setting DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.violation_session DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.violation_event DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public."user" DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.password_reset_token DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.zone DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.camera DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.violation DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.alert_webhook DISABLE ROW LEVEL SECURITY;

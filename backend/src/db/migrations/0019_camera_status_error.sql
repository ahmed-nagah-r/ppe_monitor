-- 0019_camera_status_error.sql
-- Ingestion connection reports flip an unreachable active camera to status 'error'
-- (and back to 'active' on reconnect), but camera_status_check never allowed 'error',
-- so every report containing an unreachable camera failed with a 500.
ALTER TABLE public.camera DROP CONSTRAINT IF EXISTS camera_status_check;
ALTER TABLE public.camera
  ADD CONSTRAINT camera_status_check
  CHECK (status IN ('active', 'inactive', 'maintenance', 'error'));

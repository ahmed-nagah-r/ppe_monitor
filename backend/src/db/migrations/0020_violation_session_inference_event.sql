-- 0020_violation_session_inference_event.sql
-- Every inference event id that reported into a violation_session, including ids merged into
-- an existing session by re-identification. violation_session.canonical_inference_event_id only
-- holds the first id, so media PATCHes keyed by a merged id previously returned 404.
CREATE TABLE IF NOT EXISTS public.violation_session_inference_event (
  inference_event_id TEXT PRIMARY KEY,
  session_id UUID NOT NULL REFERENCES public.violation_session(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS violation_session_inference_event_session_idx
  ON public.violation_session_inference_event (session_id);

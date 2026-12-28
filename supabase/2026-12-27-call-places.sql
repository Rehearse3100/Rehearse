-- =============================================================================
-- Rehearse — the waiting line for live calls, 2026-12-27
-- Run once in Supabase → SQL Editor. Idempotent: safe to run a second time.
-- The same changes are in supabase/FULL-SETUP.sql.
--
-- The avatar vendor allows only so many calls at the same time. A student who presses
-- Join asks the server for a place (lib/server/call-places.ts); over the limit they wait
-- in line and enter by themselves when a place frees up. One student holds one place.
--   call_lines   one row per line: how many calls may run on it at once.
--   call_places  one row per student who is in a call or in line.
--   claim_call_place  the claim, the "is it my turn?" check and the heartbeat, one caller
--                     at a time.
--   keep_call_place   the check the call's own routes make; it refreshes the place too.
-- Only the server's service role reads or writes any of it.
--
-- This file sets NO limit. Until a line has one, nobody on it can start a call, so run
-- this straight after, with your own numbers ("live" is the real site, "test" is a server
-- running with the tester flag on):
--
--   INSERT INTO public.call_lines (line, place_limit)
--   VALUES ('live', PASTE_NUMBER), ('test', PASTE_NUMBER)
--   ON CONFLICT (line) DO UPDATE SET place_limit = EXCLUDED.place_limit;
-- =============================================================================

-- One row per line: how many calls may run on it at the same time.
CREATE TABLE IF NOT EXISTS public.call_lines (
  line text PRIMARY KEY,
  place_limit integer NOT NULL
);

-- One row per student who is in a call (admitted_at set) or in line (admitted_at null).
-- UNIQUE (line, student_id) is the rule of one call per student.
CREATE TABLE IF NOT EXISTS public.call_places (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  line text NOT NULL,
  student_id uuid NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
  attempt_id uuid NOT NULL REFERENCES public.attempts(id) ON DELETE CASCADE,
  stage text NOT NULL,
  holder text NOT NULL,
  is_ready boolean NOT NULL DEFAULT false,
  joined_at timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL,
  admitted_at timestamptz,
  expires_at timestamptz,
  CONSTRAINT call_places_one_per_student UNIQUE (line, student_id)
);

-- Server only: RLS on, no policies, nothing for the browser's roles.
ALTER TABLE public.call_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.call_places ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.call_lines FROM anon, authenticated;
REVOKE ALL ON public.call_places FROM anon, authenticated;
GRANT ALL ON public.call_lines TO service_role;
GRANT ALL ON public.call_places TO service_role;

-- The claim, the poll and the heartbeat in one. From the lock to the end it runs for one
-- caller at a time, so two students can never both take the last place.
CREATE OR REPLACE FUNCTION public.claim_call_place(
  p_line text,
  p_student_id uuid,
  p_attempt_id uuid,
  p_stage text,
  p_holder text,
  p_is_ready boolean,
  p_is_join boolean,
  p_quiet_seconds integer,
  p_stale_seconds integer,
  p_waiting_stale_seconds integer,
  p_max_seconds integer
)
RETURNS TABLE (place_status text, line_position integer)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_now timestamptz;
  v_limit integer;
  v_place public.call_places%ROWTYPE;
  v_in_call integer;
  v_ahead integer;
  v_joined_at timestamptz;
BEGIN
  -- The attempt must be the student's own.
  IF NOT EXISTS (
    SELECT 1 FROM public.attempts a
    WHERE a.id = p_attempt_id AND a.student_id = p_student_id
  ) THEN
    RETURN QUERY SELECT 'refused'::text, NULL::integer;
    RETURN;
  END IF;

  -- One claim at a time. Released by itself when this request's transaction ends.
  PERFORM pg_advisory_xact_lock(7227001);
  v_now := clock_timestamp();

  SELECT l.place_limit INTO v_limit FROM public.call_lines l WHERE l.line = p_line;
  IF v_limit IS NULL THEN
    RAISE EXCEPTION 'call line "%" has no limit', p_line;
  END IF;

  -- Places nobody is behind any more free themselves here.
  DELETE FROM public.call_places c
  WHERE c.line = p_line
    AND (
      (c.admitted_at IS NOT NULL AND (
        c.last_seen_at < v_now - make_interval(secs => p_stale_seconds)
        OR c.expires_at <= v_now))
      OR (c.admitted_at IS NULL
        AND c.last_seen_at < v_now - make_interval(secs => p_waiting_stale_seconds))
    );

  SELECT c.* INTO v_place FROM public.call_places c
  WHERE c.line = p_line AND c.student_id = p_student_id;

  IF NOT FOUND THEN
    -- A later arrival always sorts later, even when the clock has not moved since the
    -- row before it (claims run one at a time, so this keeps the order of arrival exact).
    SELECT GREATEST(v_now, max(c.joined_at) + interval '1 microsecond') INTO v_joined_at
    FROM public.call_places c WHERE c.line = p_line;
    INSERT INTO public.call_places
      (line, student_id, attempt_id, stage, holder, is_ready, joined_at, last_seen_at)
    VALUES
      (p_line, p_student_id, p_attempt_id, p_stage, p_holder, p_is_ready, v_joined_at, v_now)
    RETURNING * INTO v_place;
  ELSIF v_place.holder <> p_holder
    AND v_place.last_seen_at >= v_now - make_interval(secs => p_quiet_seconds) THEN
    -- Another tab or device holds the student's place and is still there.
    RETURN QUERY SELECT 'elsewhere'::text, NULL::integer;
    RETURN;
  ELSE
    -- This tab's own place, or one a silent tab left behind: this tab keeps it, and its turn.
    UPDATE public.call_places c
    SET holder = p_holder, attempt_id = p_attempt_id, stage = p_stage,
        is_ready = p_is_ready, last_seen_at = v_now
    WHERE c.id = v_place.id
    RETURNING c.* INTO v_place;
  END IF;

  IF v_place.admitted_at IS NOT NULL THEN
    IF p_is_join THEN
      -- A new call on a place already held: its maximum length starts again.
      UPDATE public.call_places c
      SET admitted_at = v_now, expires_at = v_now + make_interval(secs => p_max_seconds)
      WHERE c.id = v_place.id;
    END IF;
    RETURN QUERY SELECT 'active'::text, NULL::integer;
    RETURN;
  END IF;

  SELECT count(*) INTO v_in_call FROM public.call_places c
  WHERE c.line = p_line AND c.admitted_at IS NOT NULL;

  -- Students ahead in line who are at their tab right now.
  SELECT count(*) INTO v_ahead FROM public.call_places c
  WHERE c.line = p_line AND c.admitted_at IS NULL AND c.is_ready
    AND c.last_seen_at >= v_now - make_interval(secs => p_quiet_seconds)
    AND (c.joined_at, c.id) < (v_place.joined_at, v_place.id);

  IF p_is_ready AND v_in_call + v_ahead < v_limit THEN
    UPDATE public.call_places c
    SET admitted_at = v_now, expires_at = v_now + make_interval(secs => p_max_seconds)
    WHERE c.id = v_place.id;
    RETURN QUERY SELECT 'active'::text, NULL::integer;
    RETURN;
  END IF;

  RETURN QUERY SELECT 'waiting'::text, v_ahead + 1;
END;
$$;

-- The check the call's own routes make (each turn, and each request to a vendor). It is
-- a heartbeat too: the one statement that checks the place also refreshes it. It never
-- brings back a place that is already stale or past its maximum.
CREATE OR REPLACE FUNCTION public.keep_call_place(
  p_line text,
  p_student_id uuid,
  p_attempt_id uuid,
  p_stage text,
  p_stale_seconds integer
)
RETURNS boolean
LANGUAGE sql
SECURITY INVOKER
SET search_path = ''
AS $$
  WITH kept AS (
    UPDATE public.call_places c
    SET last_seen_at = clock_timestamp()
    WHERE c.line = p_line
      AND c.student_id = p_student_id
      AND c.attempt_id = p_attempt_id
      AND c.stage = p_stage
      AND c.admitted_at IS NOT NULL
      AND c.expires_at > clock_timestamp()
      AND c.last_seen_at >= clock_timestamp() - make_interval(secs => p_stale_seconds)
    RETURNING 1
  )
  SELECT EXISTS (SELECT 1 FROM kept);
$$;

-- Only the server may call them (by default any role can run a new function).
REVOKE EXECUTE ON FUNCTION public.claim_call_place FROM public;
REVOKE EXECUTE ON FUNCTION public.claim_call_place FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_call_place TO service_role;
REVOKE EXECUTE ON FUNCTION public.keep_call_place FROM public;
REVOKE EXECUTE ON FUNCTION public.keep_call_place FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.keep_call_place TO service_role;

-- So the API sees the new tables and functions at once.
NOTIFY pgrst, 'reload schema';

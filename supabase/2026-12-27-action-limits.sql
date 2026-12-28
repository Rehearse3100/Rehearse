-- =============================================================================
-- Rehearse — rate limits and session starts per call place, 2026-12-27
-- Run once in Supabase → SQL Editor. Idempotent: safe to run a second time.
-- The same changes are in supabase/FULL-SETUP.sql.
--
-- SAFE TO RUN BEFORE THE NEW CODE IS DEPLOYED. Everything here is added beside what the
-- live code uses:
--   - a new table (action_counts) and three new functions the live code never calls;
--   - one new column on call_places with a default, which the live code never names;
--   - claim_call_place is re-created with the SAME arguments and the SAME answer; the
--     only change is that a Join on a place already held also sets the new column to 0.
--   - keep_call_place is not touched.
--
-- What it is for (lib/server/action-limits.ts, docs/rate-limits-design.md):
--   action_counts            one row per subject, action and window: how many times.
--   take_action              counts one action against its caps; each cap is one atomic
--                            statement ("add one only while below the cap").
--   keep_call_place_limited  the call routes' place check with the rate check inside the
--                            same call, so a turn or a spoken reply makes one round trip.
--   call_places.session_starts and use_call_session
--                            how many vendor sessions one Join has started, and the
--                            check that allows only a few.
-- Only the server's service role reads or writes any of it. No cap is stored here: the
-- caps are in the server's code and are passed in.
-- =============================================================================

-- One row per subject, action and window: how many times it happened in that window.
CREATE TABLE IF NOT EXISTS public.action_counts (
  subject text NOT NULL,
  action text NOT NULL,
  window_seconds integer NOT NULL,
  window_start timestamptz NOT NULL,
  count integer NOT NULL,
  PRIMARY KEY (subject, action, window_seconds, window_start)
);

-- Server only: RLS on, no policies, nothing for the browser's roles.
ALTER TABLE public.action_counts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.action_counts FROM anon, authenticated;
GRANT ALL ON public.action_counts TO service_role;

-- How many vendor sessions this Join has started (set back to 0 at the next Join).
ALTER TABLE public.call_places
  ADD COLUMN IF NOT EXISTS session_starts integer NOT NULL DEFAULT 0;

-- Counts one action against its caps (shortest window first). Each cap is one atomic
-- statement: add one only while the count is below the cap. A refused request is not
-- counted in the window that refused it, nor in any longer one.
CREATE OR REPLACE FUNCTION public.take_action(
  p_subject text,
  p_action text,
  p_window_seconds integer[],
  p_max integer[]
)
RETURNS TABLE (is_allowed boolean, retry_after_seconds integer, refused_window_seconds integer)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_epoch numeric := extract(epoch FROM v_now);
  v_window integer;
  v_start timestamptz;
  v_count integer;
BEGIN
  -- The caller's own finished windows for this action are cleared as it goes.
  DELETE FROM public.action_counts c
  WHERE c.subject = p_subject AND c.action = p_action
    AND c.window_start < v_now - make_interval(secs => 2 * c.window_seconds);

  FOR i IN 1 .. COALESCE(array_length(p_window_seconds, 1), 0) LOOP
    v_window := p_window_seconds[i];
    v_start := to_timestamp((floor(v_epoch / v_window) * v_window)::double precision);
    v_count := NULL;
    IF p_max[i] >= 1 THEN
      INSERT INTO public.action_counts AS c (subject, action, window_seconds, window_start, count)
      VALUES (p_subject, p_action, v_window, v_start, 1)
      ON CONFLICT (subject, action, window_seconds, window_start)
      DO UPDATE SET count = c.count + 1 WHERE c.count < p_max[i]
      RETURNING c.count INTO v_count;
    END IF;
    IF v_count IS NULL THEN
      -- At the cap: refused, with the seconds until this window ends.
      RETURN QUERY SELECT false,
        GREATEST(1, ceil(extract(epoch FROM v_start) + v_window - v_epoch)::integer),
        v_window;
      RETURN;
    END IF;
  END LOOP;

  RETURN QUERY SELECT true, NULL::integer, NULL::integer;
END;
$$;

-- The place check for a call route, with the rate check in the same call. A student with
-- no place is not counted. A refused request still refreshed the place.
CREATE OR REPLACE FUNCTION public.keep_call_place_limited(
  p_line text,
  p_student_id uuid,
  p_attempt_id uuid,
  p_stage text,
  p_stale_seconds integer,
  p_subject text,
  p_action text,
  p_window_seconds integer[],
  p_max integer[]
)
RETURNS TABLE (has_place boolean, is_allowed boolean, retry_after_seconds integer, refused_window_seconds integer)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF NOT public.keep_call_place(p_line, p_student_id, p_attempt_id, p_stage, p_stale_seconds) THEN
    RETURN QUERY SELECT false, false, NULL::integer, NULL::integer;
    RETURN;
  END IF;
  RETURN QUERY
    SELECT true, t.is_allowed, t.retry_after_seconds, t.refused_window_seconds
    FROM public.take_action(p_subject, p_action, p_window_seconds, p_max) t;
END;
$$;

-- The place check for a route that starts a vendor session. With p_is_start false it only
-- asks "may one more start?"; with true it also counts the start. One statement either
-- way, and like keep_call_place it refreshes the place.
CREATE OR REPLACE FUNCTION public.use_call_session(
  p_line text,
  p_student_id uuid,
  p_attempt_id uuid,
  p_stage text,
  p_stale_seconds integer,
  p_max_starts integer,
  p_is_start boolean
)
RETURNS boolean
LANGUAGE sql
SECURITY INVOKER
SET search_path = ''
AS $$
  WITH used AS (
    UPDATE public.call_places c
    SET last_seen_at = clock_timestamp(),
        session_starts = c.session_starts + CASE WHEN p_is_start THEN 1 ELSE 0 END
    WHERE c.line = p_line
      AND c.student_id = p_student_id
      AND c.attempt_id = p_attempt_id
      AND c.stage = p_stage
      AND c.admitted_at IS NOT NULL
      AND c.expires_at > clock_timestamp()
      AND c.last_seen_at >= clock_timestamp() - make_interval(secs => p_stale_seconds)
      AND c.session_starts < p_max_starts
    RETURNING 1
  )
  SELECT EXISTS (SELECT 1 FROM used);
$$;

-- The claim, the poll and the heartbeat in one (unchanged arguments and answer; see
-- supabase/2026-12-27-call-places.sql). The one change: a Join on a place already held
-- also starts its session starts again.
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
      -- A new call on a place already held: its maximum length and its session starts
      -- begin again.
      UPDATE public.call_places c
      SET admitted_at = v_now, expires_at = v_now + make_interval(secs => p_max_seconds),
          session_starts = 0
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

-- Only the server may call them (by default any role can run a new function).
REVOKE EXECUTE ON FUNCTION public.take_action FROM public;
REVOKE EXECUTE ON FUNCTION public.take_action FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.take_action TO service_role;
REVOKE EXECUTE ON FUNCTION public.keep_call_place_limited FROM public;
REVOKE EXECUTE ON FUNCTION public.keep_call_place_limited FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.keep_call_place_limited TO service_role;
REVOKE EXECUTE ON FUNCTION public.use_call_session FROM public;
REVOKE EXECUTE ON FUNCTION public.use_call_session FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.use_call_session TO service_role;
REVOKE EXECUTE ON FUNCTION public.claim_call_place FROM public;
REVOKE EXECUTE ON FUNCTION public.claim_call_place FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_call_place TO service_role;

-- So the API sees the new table, column and functions at once.
NOTIFY pgrst, 'reload schema';

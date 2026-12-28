-- =============================================================================
-- Rehearse — FULL greenfield Supabase setup (single paste)
-- Paste this ENTIRE file into Supabase → SQL Editor → Run once on a new project.
-- Idempotent: safe to run a second time.
-- Does NOT seed the 64 data-room companies (run generate-prospect-directory.ts after).
-- =============================================================================

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- ── Profiles (professors via Supabase Auth) ───────────────────────────────────
CREATE TABLE IF NOT EXISTS public.profiles (
  id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  full_name text NOT NULL,
  role text NOT NULL CHECK (role IN ('student', 'teacher')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  INSERT INTO public.profiles (id, full_name, role)
  VALUES (
    NEW.id,
    COALESCE(NEW.raw_user_meta_data->>'full_name', 'User'),
    COALESCE(NEW.raw_user_meta_data->>'role', 'student')
  )
  ON CONFLICT (id) DO NOTHING;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();

-- ── Simulations ──────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.simulations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  teacher_id uuid REFERENCES public.profiles(id) ON DELETE CASCADE,
  title text NOT NULL,
  description text,
  persona_name text NOT NULL,
  persona_role text NOT NULL,
  persona_system_prompt text NOT NULL,
  product_context text NOT NULL,
  simli_face_id text NOT NULL DEFAULT '',
  anam_avatar_ids jsonb NOT NULL DEFAULT '{}'::jsonb,
  anam_voice_ids jsonb NOT NULL DEFAULT '{}'::jsonb,
  call_voice_ids jsonb NOT NULL DEFAULT '{}'::jsonb,
  call_avatar_ids jsonb NOT NULL DEFAULT '{}'::jsonb,
  is_published boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.simulations
  ADD COLUMN IF NOT EXISTS anam_avatar_ids jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.simulations
  ADD COLUMN IF NOT EXISTS anam_voice_ids jsonb NOT NULL DEFAULT '{}'::jsonb;

COMMENT ON COLUMN public.simulations.anam_avatar_ids IS
  'Per-stage Anam avatar UUIDs, e.g. {"discovery":"…","objections":"…"}';

COMMENT ON COLUMN public.simulations.anam_voice_ids IS
  'Per-stage Anam voice UUIDs, e.g. {"discovery":"…","objections":"…"}';

-- 2026-12-27: the persona voices and faces of the separate call I/O (the split call), one
-- set per simulation, by call stage. Vendor-neutral names. No ids are seeded here: they
-- are stored with a separate UPDATE (see the OPTIONAL block near the end of this file).
ALTER TABLE public.simulations
  ADD COLUMN IF NOT EXISTS call_voice_ids jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.simulations
  ADD COLUMN IF NOT EXISTS call_avatar_ids jsonb NOT NULL DEFAULT '{}'::jsonb;

COMMENT ON COLUMN public.simulations.call_voice_ids IS
  'Per-stage voice ids for the separate call I/O, e.g. {"discovery":"…","objections":"…"}';

COMMENT ON COLUMN public.simulations.call_avatar_ids IS
  'Per-stage avatar ids for the separate call I/O, e.g. {"discovery":"…","objections":"…"}';

-- ── Classes ──────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.classes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  professor_id uuid REFERENCES public.profiles(id) ON DELETE CASCADE,
  name text NOT NULL,
  description text,
  join_code text NOT NULL UNIQUE,
  is_active boolean NOT NULL DEFAULT true,
  card_image_url text,
  card_color_scheme text DEFAULT 'default',
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ── Students (app auth — NOT Supabase Auth) ───────────────────────────────────
CREATE TABLE IF NOT EXISTS public.students (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  username text NOT NULL,
  display_name text NOT NULL,
  password_hash text NOT NULL,
  joined_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT students_username_unique UNIQUE (username)
);

-- ── Student ↔ class enrollments ──────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.student_classes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id uuid NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
  class_id uuid NOT NULL REFERENCES public.classes(id) ON DELETE CASCADE,
  professor_id uuid REFERENCES public.profiles(id) ON DELETE CASCADE,
  joined_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (student_id, class_id)
);

-- ── Class ↔ simulation assignments ───────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.class_simulations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  class_id uuid NOT NULL REFERENCES public.classes(id) ON DELETE CASCADE,
  simulation_id uuid NOT NULL REFERENCES public.simulations(id) ON DELETE CASCADE,
  added_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (class_id, simulation_id)
);

-- ── Attempts ─────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id uuid REFERENCES public.students(id) ON DELETE CASCADE,
  simulation_id uuid NOT NULL REFERENCES public.simulations(id) ON DELETE CASCADE,
  class_id uuid REFERENCES public.classes(id) ON DELETE SET NULL,
  student_class_id uuid REFERENCES public.student_classes(id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'in_progress'
    CHECK (status IN ('in_progress', 'completed', 'abandoned')),
  current_stage text NOT NULL DEFAULT 'lead_gen',
  total_score integer NOT NULL DEFAULT 0,
  stage_data jsonb,
  lead_selection_attempts integer NOT NULL DEFAULT 0,
  started_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);

CREATE INDEX IF NOT EXISTS attempts_student_id_idx ON public.attempts (student_id);
CREATE INDEX IF NOT EXISTS attempts_simulation_id_idx ON public.attempts (simulation_id);
CREATE INDEX IF NOT EXISTS attempts_class_id_idx ON public.attempts (class_id);

-- ── Stage scores ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.stage_scores (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  attempt_id uuid NOT NULL REFERENCES public.attempts(id) ON DELETE CASCADE,
  stage text NOT NULL,
  score integer NOT NULL CHECK (score BETWEEN 0 AND 100),
  feedback text,
  transcript text,
  badges_earned text[] NOT NULL DEFAULT '{}'::text[],
  completed_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (attempt_id, stage)
);

-- Background Tempo badge grading (POST /api/student/grade-badges).
-- badges_status values ('pending' | 'grading' | 'done') are validated in app code.
ALTER TABLE public.stage_scores
  ADD COLUMN IF NOT EXISTS badges_status text NOT NULL DEFAULT 'done';
ALTER TABLE public.stage_scores
  ADD COLUMN IF NOT EXISTS badges_claimed_at timestamptz;
ALTER TABLE public.stage_scores
  ADD COLUMN IF NOT EXISTS badges_claim_id uuid;

-- AI call notes for a finished Tempo call (POST /api/student/call-notes), written
-- once and shown in the Reference Library. Shape validated in app code.
ALTER TABLE public.stage_scores
  ADD COLUMN IF NOT EXISTS call_notes jsonb;

-- ── CRM: opportunity logs ────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.crm_log_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  attempt_id uuid NOT NULL REFERENCES public.attempts(id) ON DELETE CASCADE,
  stage text NOT NULL,
  fields jsonb NOT NULL DEFAULT '{}'::jsonb,
  submitted_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (attempt_id, stage)
);

CREATE INDEX IF NOT EXISTS crm_log_entries_attempt_id_idx
  ON public.crm_log_entries (attempt_id);

-- ── CRM: account notes (1 per attempt) ───────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.crm_account_notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  attempt_id uuid NOT NULL REFERENCES public.attempts(id) ON DELETE CASCADE,
  notes text NOT NULL DEFAULT '',
  fields jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (attempt_id)
);

-- ── CRM: contact notes (Dana / Kim slots) ────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.crm_contact_notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  attempt_id uuid NOT NULL REFERENCES public.attempts(id) ON DELETE CASCADE,
  contact_key text NOT NULL,
  role text NOT NULL DEFAULT '',
  notes text NOT NULL DEFAULT '',
  fields jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (attempt_id, contact_key)
);

CREATE INDEX IF NOT EXISTS crm_contact_notes_attempt_id_idx
  ON public.crm_contact_notes (attempt_id);

-- ── CRM: leads ───────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.crm_leads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  attempt_id uuid NOT NULL REFERENCES public.attempts(id) ON DELETE CASCADE,
  company_name text NOT NULL DEFAULT '',
  contact_name text NOT NULL DEFAULT '',
  contact_title text NOT NULL DEFAULT '',
  why_fit text NOT NULL DEFAULT '',
  trigger_event text NOT NULL DEFAULT '',
  next_step text NOT NULL DEFAULT '',
  decision_maker_rationale text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'new'
    CHECK (status IN ('new', 'shortlisted', 'selected', 'converted')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.crm_leads
  ADD COLUMN IF NOT EXISTS decision_maker_rationale text NOT NULL DEFAULT '';

ALTER TABLE public.crm_leads DROP CONSTRAINT IF EXISTS crm_leads_status_check;
ALTER TABLE public.crm_leads
  ADD CONSTRAINT crm_leads_status_check
  CHECK (status IN ('new', 'shortlisted', 'selected', 'converted'));

CREATE INDEX IF NOT EXISTS crm_leads_attempt_id_idx ON public.crm_leads (attempt_id);
CREATE INDEX IF NOT EXISTS crm_leads_attempt_status_idx
  ON public.crm_leads (attempt_id, status);

-- ── Prospect directory (companies) ───────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.crm_prospect_directory (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  simulation_id uuid NOT NULL REFERENCES public.simulations(id) ON DELETE CASCADE,
  company_name text NOT NULL,
  industry text NOT NULL DEFAULT '',
  size_locations text NOT NULL DEFAULT '',
  signal_hint text NOT NULL DEFAULT '',
  hidden_claim text,
  entry_type text NOT NULL DEFAULT 'filler'
    CHECK (entry_type IN ('target', 'crafted_decoy', 'filler')),
  is_active boolean NOT NULL DEFAULT true,
  in_data_room boolean NOT NULL DEFAULT false,
  vertical text,
  locations integer,
  metro text,
  in_territory boolean,
  size_note text,
  online_booking boolean,
  blurb text,
  public_signals jsonb,
  research_facts jsonb,
  class text,
  subtype text,
  fit_rank integer,
  trigger_quality text,
  keyed_trigger text,
  best_contact text,
  why text,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.crm_prospect_directory
  ADD COLUMN IF NOT EXISTS in_data_room boolean NOT NULL DEFAULT false;
ALTER TABLE public.crm_prospect_directory
  ADD COLUMN IF NOT EXISTS vertical text;
ALTER TABLE public.crm_prospect_directory
  ADD COLUMN IF NOT EXISTS locations integer;
ALTER TABLE public.crm_prospect_directory
  ADD COLUMN IF NOT EXISTS metro text;
ALTER TABLE public.crm_prospect_directory
  ADD COLUMN IF NOT EXISTS in_territory boolean;
ALTER TABLE public.crm_prospect_directory
  ADD COLUMN IF NOT EXISTS size_note text;
ALTER TABLE public.crm_prospect_directory
  ADD COLUMN IF NOT EXISTS online_booking boolean;
ALTER TABLE public.crm_prospect_directory
  ADD COLUMN IF NOT EXISTS blurb text;
ALTER TABLE public.crm_prospect_directory
  ADD COLUMN IF NOT EXISTS public_signals jsonb;
ALTER TABLE public.crm_prospect_directory
  ADD COLUMN IF NOT EXISTS research_facts jsonb;
ALTER TABLE public.crm_prospect_directory
  ADD COLUMN IF NOT EXISTS class text;
ALTER TABLE public.crm_prospect_directory
  ADD COLUMN IF NOT EXISTS subtype text;
ALTER TABLE public.crm_prospect_directory
  ADD COLUMN IF NOT EXISTS fit_rank integer;
ALTER TABLE public.crm_prospect_directory
  ADD COLUMN IF NOT EXISTS trigger_quality text;
ALTER TABLE public.crm_prospect_directory
  ADD COLUMN IF NOT EXISTS keyed_trigger text;
ALTER TABLE public.crm_prospect_directory
  ADD COLUMN IF NOT EXISTS best_contact text;
ALTER TABLE public.crm_prospect_directory
  ADD COLUMN IF NOT EXISTS why text;

CREATE INDEX IF NOT EXISTS crm_prospect_directory_simulation_id_idx
  ON public.crm_prospect_directory (simulation_id);

CREATE UNIQUE INDEX IF NOT EXISTS crm_prospect_directory_one_target_per_sim_idx
  ON public.crm_prospect_directory (simulation_id)
  WHERE entry_type = 'target' AND is_active = true;

-- ── Prospect directory contacts (3 per company) ──────────────────────────────
CREATE TABLE IF NOT EXISTS public.crm_prospect_contacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.crm_prospect_directory(id) ON DELETE CASCADE,
  contact_name text NOT NULL DEFAULT '',
  contact_title text NOT NULL DEFAULT '',
  department text NOT NULL DEFAULT '',
  gender text,
  is_correct_contact boolean NOT NULL DEFAULT false,
  stronger_axis text,
  weaker_axis text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS crm_prospect_contacts_company_id_idx
  ON public.crm_prospect_contacts (company_id);

-- ── Prospect documents (Profile / News — kept empty; generator does not seed) ─
CREATE TABLE IF NOT EXISTS public.crm_prospect_documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.crm_prospect_directory(id) ON DELETE CASCADE,
  doc_type text NOT NULL CHECK (doc_type IN ('profile', 'news')),
  title text NOT NULL DEFAULT '',
  content text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, doc_type)
);

CREATE INDEX IF NOT EXISTS crm_prospect_documents_company_id_idx
  ON public.crm_prospect_documents (company_id);

-- ── Data Room chat usage (one row per question; message limits) ─────────────
-- Read and written only by the server's service client (app/api/student/data-room-chat,
-- lib/data-room-chat-guard.ts); cleared on Restart. RLS on, no policies.
CREATE TABLE IF NOT EXISTS public.data_room_chat_usage (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  attempt_id uuid NOT NULL REFERENCES public.attempts(id) ON DELETE CASCADE,
  student_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS data_room_chat_usage_attempt_created_idx
  ON public.data_room_chat_usage (attempt_id, created_at);

-- ── Failed student logins (login limits, 2026-11-08) ─────────────────────────
-- One row per failed student login (unknown username or wrong password); a
-- successful login writes nothing. username is lowercased; ip_hash is the SHA-256
-- of the client IP (never the IP itself). Read and written only by the server's
-- service client (app/api/student/login, lib/student-login-limits.ts). RLS on, no
-- policies; anon and authenticated have no privileges on it.
CREATE TABLE IF NOT EXISTS public.student_login_failures (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  username text NOT NULL,
  ip_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS student_login_failures_username_created_idx
  ON public.student_login_failures (username, created_at);
CREATE INDEX IF NOT EXISTS student_login_failures_ip_created_idx
  ON public.student_login_failures (ip_hash, created_at);

-- ── The waiting line for live calls (2026-12-27) ─────────────────────────────
-- The avatar vendor allows only so many calls at the same time. A student who presses
-- Join asks the server for a place (lib/server/call-places.ts); over the limit they wait
-- in line. Written and read only by the service client. RLS on, no policies; anon and
-- authenticated have no privileges on either table. The two functions are further down.
-- One row per line: how many calls may run on it at the same time. No limit is seeded.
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
  session_starts integer NOT NULL DEFAULT 0,
  CONSTRAINT call_places_one_per_student UNIQUE (line, student_id)
);

-- 2026-12-27 (rate limits): how many vendor sessions this Join has started (set back to
-- 0 at the next Join). Added here too for a database set up before.
ALTER TABLE public.call_places
  ADD COLUMN IF NOT EXISTS session_starts integer NOT NULL DEFAULT 0;

-- ── Rate limits (2026-12-27) ─────────────────────────────────────────────────
-- One row per subject, action and window: how many times it happened in that window
-- (lib/server/action-limits.ts). Written and read only by the service client. RLS on, no
-- policies; anon and authenticated have no privileges on it. No cap is stored here: the
-- caps are in the server's code and are passed to the functions further down.
CREATE TABLE IF NOT EXISTS public.action_counts (
  subject text NOT NULL,
  action text NOT NULL,
  window_seconds integer NOT NULL,
  window_start timestamptz NOT NULL,
  count integer NOT NULL,
  PRIMARY KEY (subject, action, window_seconds, window_start)
);

-- ── RLS ──────────────────────────────────────────────────────────────────────
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.simulations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.classes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.students ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.student_classes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.class_simulations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stage_scores ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_log_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_account_notes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_contact_notes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_leads ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_prospect_directory ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_prospect_contacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_prospect_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.data_room_chat_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.student_login_failures ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.call_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.call_places ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.action_counts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users read own profile" ON public.profiles;
CREATE POLICY "Users read own profile" ON public.profiles
  FOR SELECT USING (auth.uid() = id);

DROP POLICY IF EXISTS "Users update own profile" ON public.profiles;
CREATE POLICY "Users update own profile" ON public.profiles
  FOR UPDATE USING (auth.uid() = id);

DROP POLICY IF EXISTS "Users insert own profile" ON public.profiles;
CREATE POLICY "Users insert own profile" ON public.profiles
  FOR INSERT WITH CHECK (auth.uid() = id);

DROP POLICY IF EXISTS "professors_read_profiles_for_sim_attempts" ON public.profiles;
CREATE POLICY "professors_read_profiles_for_sim_attempts" ON public.profiles
  FOR SELECT USING (
    EXISTS (
      SELECT 1
      FROM public.attempts a
      JOIN public.simulations s ON s.id = a.simulation_id
      WHERE a.student_id = profiles.id
        AND s.teacher_id = auth.uid()
    )
  );

DROP POLICY IF EXISTS "Teachers manage own simulations" ON public.simulations;
CREATE POLICY "Teachers manage own simulations" ON public.simulations
  FOR ALL TO authenticated
  USING (auth.uid() = teacher_id)
  WITH CHECK (auth.uid() = teacher_id);

DROP POLICY IF EXISTS "Students read published simulations" ON public.simulations;
CREATE POLICY "Students read published simulations" ON public.simulations
  FOR SELECT USING (is_published = true OR auth.uid() = teacher_id);

DROP POLICY IF EXISTS "professors_manage_own_classes" ON public.classes;
CREATE POLICY "professors_manage_own_classes" ON public.classes
  FOR ALL TO authenticated
  USING (professor_id = auth.uid())
  WITH CHECK (professor_id = auth.uid());

-- 2026-11-08: no longer created. It let anon and every signed-in teacher read every
-- class and its join code; teachers keep "professors_manage_own_classes", and students
-- read classes through the server's service client.
DROP POLICY IF EXISTS "anyone_read_classes" ON public.classes;

DROP POLICY IF EXISTS "service_role_students" ON public.students;
CREATE POLICY "service_role_students" ON public.students
  FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "professors_read_enrolled_students" ON public.students;
CREATE POLICY "professors_read_enrolled_students" ON public.students
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.student_classes sc
      WHERE sc.student_id = students.id
        AND sc.professor_id = auth.uid()
    )
  );

DROP POLICY IF EXISTS "service_role_all_student_classes" ON public.student_classes;
CREATE POLICY "service_role_all_student_classes" ON public.student_classes
  FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "professors_read_their_student_classes" ON public.student_classes;
CREATE POLICY "professors_read_their_student_classes" ON public.student_classes
  FOR SELECT TO authenticated
  USING (professor_id = auth.uid());

DROP POLICY IF EXISTS "professors_manage_class_simulations" ON public.class_simulations;
CREATE POLICY "professors_manage_class_simulations" ON public.class_simulations
  FOR ALL TO authenticated
  USING (
    class_id IN (SELECT id FROM public.classes WHERE professor_id = auth.uid())
  )
  WITH CHECK (
    class_id IN (SELECT id FROM public.classes WHERE professor_id = auth.uid())
  );

DROP POLICY IF EXISTS "anyone_read_class_simulations" ON public.class_simulations;
CREATE POLICY "anyone_read_class_simulations" ON public.class_simulations
  FOR SELECT USING (true);

DROP POLICY IF EXISTS "Teachers read class student attempts" ON public.attempts;
CREATE POLICY "Teachers read class student attempts" ON public.attempts
  FOR SELECT USING (
    EXISTS (
      SELECT 1 FROM public.simulations s
      WHERE s.id = attempts.simulation_id AND s.teacher_id = auth.uid()
    )
  );

DROP POLICY IF EXISTS "Teachers read stage scores" ON public.stage_scores;
CREATE POLICY "Teachers read stage scores" ON public.stage_scores
  FOR SELECT USING (
    EXISTS (
      SELECT 1
      FROM public.attempts a
      JOIN public.simulations s ON s.id = a.simulation_id
      WHERE a.id = stage_scores.attempt_id AND s.teacher_id = auth.uid()
    )
  );

DROP POLICY IF EXISTS "service_role_crm_log_entries" ON public.crm_log_entries;
CREATE POLICY "service_role_crm_log_entries" ON public.crm_log_entries
  FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "service_role_crm_account_notes" ON public.crm_account_notes;
CREATE POLICY "service_role_crm_account_notes" ON public.crm_account_notes
  FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "service_role_crm_contact_notes" ON public.crm_contact_notes;
CREATE POLICY "service_role_crm_contact_notes" ON public.crm_contact_notes
  FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "service_role_crm_leads" ON public.crm_leads;
CREATE POLICY "service_role_crm_leads" ON public.crm_leads
  FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "service_role_crm_prospect_directory" ON public.crm_prospect_directory;
CREATE POLICY "service_role_crm_prospect_directory" ON public.crm_prospect_directory
  FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "service_role_crm_prospect_contacts" ON public.crm_prospect_contacts;
CREATE POLICY "service_role_crm_prospect_contacts" ON public.crm_prospect_contacts
  FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "service_role_crm_prospect_documents" ON public.crm_prospect_documents;
CREATE POLICY "service_role_crm_prospect_documents" ON public.crm_prospect_documents
  FOR ALL TO service_role USING (true) WITH CHECK (true);

-- ── Grants ───────────────────────────────────────────────────────────────────
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;

GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO authenticated;
-- 2026-11-08: the anon key reads none of these (students use the service client);
-- revoked so a database set up before still loses them when this file is re-run.
REVOKE SELECT ON public.classes FROM anon;
REVOKE SELECT ON public.class_simulations FROM anon;
REVOKE SELECT ON public.simulations FROM anon;
-- Failed student logins: service role only (after the grant above).
REVOKE ALL ON public.student_login_failures FROM anon, authenticated;
-- The waiting line for live calls: service role only (after the grant above).
REVOKE ALL ON public.call_lines FROM anon, authenticated;
REVOKE ALL ON public.call_places FROM anon, authenticated;
GRANT ALL ON public.call_lines TO service_role;
GRANT ALL ON public.call_places TO service_role;
-- Rate limits: service role only (after the grant above).
REVOKE ALL ON public.action_counts FROM anon, authenticated;
GRANT ALL ON public.action_counts TO service_role;

-- Must follow GRANT SELECT ON ALL TABLES so authenticated cannot read password_hash.
REVOKE SELECT ON public.students FROM anon, authenticated;
GRANT SELECT (id, username, display_name, joined_at) ON public.students TO authenticated;

GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO service_role;

-- ── The waiting line for live calls: its two functions (2026-12-27) ──────────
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

-- ── Rate limits: their functions (2026-12-27) ────────────────────────────────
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

REVOKE EXECUTE ON FUNCTION public.take_action FROM public;
REVOKE EXECUTE ON FUNCTION public.take_action FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.take_action TO service_role;
REVOKE EXECUTE ON FUNCTION public.keep_call_place_limited FROM public;
REVOKE EXECUTE ON FUNCTION public.keep_call_place_limited FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.keep_call_place_limited TO service_role;
REVOKE EXECUTE ON FUNCTION public.use_call_session FROM public;
REVOKE EXECUTE ON FUNCTION public.use_call_session FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.use_call_session TO service_role;

-- ── Storage: onboarding videos (public bucket) ───────────────────────────────
INSERT INTO storage.buckets (id, name, public)
VALUES ('onboarding-videos', 'onboarding-videos', true)
ON CONFLICT (id) DO NOTHING;

DROP POLICY IF EXISTS "Public read onboarding-videos" ON storage.objects;
CREATE POLICY "Public read onboarding-videos" ON storage.objects
  FOR SELECT
  USING (bucket_id = 'onboarding-videos');

DROP POLICY IF EXISTS "Service role write onboarding-videos" ON storage.objects;
CREATE POLICY "Service role write onboarding-videos" ON storage.objects
  FOR ALL TO service_role
  USING (bucket_id = 'onboarding-videos')
  WITH CHECK (bucket_id = 'onboarding-videos');

-- ── Seed: Rehearse Essentials class ──────────────────────────────────────────
INSERT INTO public.classes (
  id, professor_id, name, description, join_code, is_active, created_at
) VALUES (
  '00000000-0000-0000-0000-000000000001',
  NULL,
  'Rehearse Essentials',
  'Curated simulations from Rehearse — available to every student.',
  'DEFAULT',
  true,
  now()
)
ON CONFLICT (id) DO NOTHING;

-- ── Seed: Tempo simulation (EXACT ID required by lib/constants.ts) ───────────
-- Live Discovery / Objection prompts are built on the server by the shared call brain
-- (lib/server/call-prompt.ts + lib/server/tempo-call-cards.ts), not from this row.
-- persona_system_prompt / product_context must still be non-empty (NOT NULL).
-- persona_system_prompt intentionally holds NO scenario details (security).
INSERT INTO public.simulations (
  id,
  teacher_id,
  title,
  description,
  persona_name,
  persona_role,
  persona_system_prompt,
  product_context,
  simli_face_id,
  anam_avatar_ids,
  anam_voice_ids,
  is_published,
  created_at
) VALUES (
  '00000000-0000-0000-0000-000000000002',
  NULL,
  'Tempo: Your First Deal',
  'Run a full B2B sales cycle for Tempo, from finding the right account to closing the deal.',
  'Dana Reyes',
  'Director of Operations',
  'Runtime persona prompt is defined in application code. This row intentionally contains no scenario details.',
  $$Tempo AI is an AI-powered patient scheduling platform for dental practices. It integrates with Dentrix and OpenDental, sends automated multi-channel reminders, handles routine re-bookings, and reduces no-shows by up to 40%. Pricing starts around $800/month per location with volume discounts for multi-site groups.$$,
  '',
  '{"discovery":"071b0286-4cce-4808-bee2-e642f1062de3","objections":"ecfb2ddb-80ec-4526-88a7-299a4738957c"}'::jsonb,
  '{"discovery":"d338ed86-05e6-4ca0-a3fc-3d438ddb1a96","objections":"e67be56c-ca90-4e19-8399-b8ecc04e3712"}'::jsonb,
  true,
  now()
)
ON CONFLICT (id) DO NOTHING;

-- Scrub scenario details if an older seed already inserted a full persona prompt.
UPDATE public.simulations
SET persona_system_prompt =
  'Runtime persona prompt is defined in application code. This row intentionally contains no scenario details.'
WHERE id = '00000000-0000-0000-0000-000000000002'
  AND persona_system_prompt IS DISTINCT FROM
    'Runtime persona prompt is defined in application code. This row intentionally contains no scenario details.';

-- Keep Tempo class-card title/description non-spoiling on re-run.
UPDATE public.simulations
SET
  title = 'Tempo: Your First Deal',
  description = 'Run a full B2B sales cycle for Tempo, from finding the right account to closing the deal.'
WHERE id = '00000000-0000-0000-0000-000000000002'
  AND (
    title IS DISTINCT FROM 'Tempo: Your First Deal'
    OR description IS DISTINCT FROM
      'Run a full B2B sales cycle for Tempo, from finding the right account to closing the deal.'
  );

INSERT INTO public.class_simulations (class_id, simulation_id)
VALUES (
  '00000000-0000-0000-0000-000000000001',
  '00000000-0000-0000-0000-000000000002'
)
ON CONFLICT (class_id, simulation_id) DO NOTHING;

NOTIFY pgrst, 'reload schema';

-- =============================================================================
-- OPTIONAL — only if Anam IDs need to be replaced later (already seeded above)
-- =============================================================================
-- UPDATE public.simulations
--   SET anam_avatar_ids = '{"discovery":"PASTE","objections":"PASTE"}'::jsonb,
--       anam_voice_ids  = '{"discovery":"PASTE","objections":"PASTE"}'::jsonb
-- WHERE id = '00000000-0000-0000-0000-000000000002';

-- =============================================================================
-- OPTIONAL — the split call's voices and faces (not seeded above: no ids in this file)
-- =============================================================================
-- UPDATE public.simulations
--   SET call_voice_ids  = '{"discovery":"PASTE","objections":"PASTE"}'::jsonb,
--       call_avatar_ids = '{"discovery":"PASTE","objections":"PASTE"}'::jsonb
-- WHERE id = '00000000-0000-0000-0000-000000000002';

-- =============================================================================
-- REQUIRED before any live call — the waiting line's limits (not seeded above: no
-- numbers in this file). Until a line has a limit, nobody on it can start a call.
-- "live" is the real site; "test" is a server running with the tester flag on.
-- =============================================================================
-- INSERT INTO public.call_lines (line, place_limit)
-- VALUES ('live', PASTE_NUMBER), ('test', PASTE_NUMBER)
-- ON CONFLICT (line) DO UPDATE SET place_limit = EXCLUDED.place_limit;

-- ── Final check (SQL Editor shows only the last result) ──────────────────────
SELECT
  (
    SELECT COUNT(*)::int
    FROM information_schema.tables
    WHERE table_schema = 'public'
      AND table_name = ANY (ARRAY[
        'profiles',
        'simulations',
        'classes',
        'students',
        'student_classes',
        'class_simulations',
        'attempts',
        'stage_scores',
        'crm_log_entries',
        'crm_account_notes',
        'crm_contact_notes',
        'crm_leads',
        'crm_prospect_directory',
        'crm_prospect_contacts',
        'crm_prospect_documents',
        'data_room_chat_usage',
        'student_login_failures',
        'call_lines',
        'call_places',
        'action_counts'
      ])
  ) AS expected_tables_present,
  EXISTS (
    SELECT 1
    FROM public.simulations
    WHERE id = '00000000-0000-0000-0000-000000000002'
  ) AS tempo_row_exists,
  EXISTS (
    SELECT 1
    FROM public.simulations
    WHERE id = '00000000-0000-0000-0000-000000000002'
      AND COALESCE(anam_avatar_ids->>'discovery', '') <> ''
      AND COALESCE(anam_avatar_ids->>'objections', '') <> ''
      AND COALESCE(anam_voice_ids->>'discovery', '') <> ''
      AND COALESCE(anam_voice_ids->>'objections', '') <> ''
  ) AS anam_ids_populated,
  EXISTS (
    SELECT 1
    FROM storage.buckets
    WHERE id = 'onboarding-videos' AND public = true
  ) AS onboarding_videos_bucket_public,
  EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'crm_prospect_directory'
      AND column_name = 'research_facts'
  )
  AND EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'crm_prospect_directory'
      AND column_name = 'in_data_room'
  )
  AND EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'crm_prospect_directory'
      AND column_name = 'vertical'
  ) AS data_room_v2_columns_present,
  (
    EXISTS (
      SELECT 1 FROM pg_policies
      WHERE schemaname = 'public' AND tablename = 'simulations'
        AND policyname = 'Teachers manage own simulations'
        AND with_check IS NOT NULL
        AND qual NOT ILIKE '%IS NULL%'
    )
    AND EXISTS (
      SELECT 1 FROM pg_policies
      WHERE schemaname = 'public' AND tablename = 'classes'
        AND policyname = 'professors_manage_own_classes'
        AND with_check IS NOT NULL
        AND qual NOT ILIKE '%IS NULL%'
    )
    AND EXISTS (
      SELECT 1 FROM pg_policies
      WHERE schemaname = 'public' AND tablename = 'class_simulations'
        AND policyname = 'professors_manage_class_simulations'
        AND with_check IS NOT NULL
        AND qual NOT ILIKE '%00000000-0000-0000-0000-000000000001%'
    )
  ) AS ownerless_rows_protected,
  EXISTS (
    SELECT 1
    FROM public.simulations
    WHERE id = '00000000-0000-0000-0000-000000000002'
      AND persona_system_prompt =
        'Runtime persona prompt is defined in application code. This row intentionally contains no scenario details.'
  ) AS tempo_prompt_scrubbed,
  (
    NOT has_column_privilege('authenticated', 'public.students', 'password_hash', 'SELECT')
  ) AS password_hash_hidden;

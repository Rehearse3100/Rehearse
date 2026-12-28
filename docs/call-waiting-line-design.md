# The waiting line for live calls: design (Part A) and what was built (Part B)

Status: sections 1 to 9 are the design as written in Part A, before anything was built
(kept as written, except where a later section says it was updated in place). The
recommended answers to the open questions were accepted on 2026-12-27;
section 10 records them, and section 11 records the one change made with the go-ahead for
Part B (the place check is also a heartbeat). Part B is built: section 12 says what
differs from the design and why.

**Correction (2026-12-28):** this note treats the tester flag as local only, and so treats
`live` as the real site's line and `test` as a local tester's. That is wrong: the flag is
on in the live Vercel deployment. While it is, the live site's calls are on the `test`
line, and a local server with the flag on shares that line with it. The rate limits built
afterwards (`docs/rate-limits-design.md`) also changed two things described here:
`keepCallPlace` now takes the route's action and makes one database call for place and
rate (`keep_call_place_limited`), and a Join allows three vendor session starts
(`call_places.session_starts`, `use_call_session`).

Scope: the two live calls (Discovery and Objections). Negotiation, the rubric, the scores,
the call brain and rate limits are not touched.

---

## 1. The design in short

- A student who presses Join asks the server for a **place**. The server answers one of
  three things: you have a place (the call starts as it does today), you are in line (with
  your number), or you already hold a place in another tab or on another device.
- The state lives in Supabase, in one small table with one row per student who is in a
  call or in line. One Postgres function does the whole claim under a lock, so two
  students who click at the same moment can never both take the last place.
- The limit is one number in the database, read inside that same function. It never
  leaves the server.
- The same request is the claim, the "am I in yet?" check and the heartbeat. The page
  repeats it every 5 seconds while waiting and every 15 seconds during the call.
- A place whose page has not been heard from for 75 seconds is freed. A place also ends
  after a hard maximum of 21 minutes (the call's own longest clock plus a margin).
- Every route that starts or feeds a call checks the place on the server and refuses
  without one.
- Nothing in the waiting-line code names Tempo or a vendor. It knows a student, an
  attempt, a stage name and a tab.

---

## 2. What I confirmed in official documentation

Sources are named in words. Where a page did not say something, that is stated.

**Supabase, "Database Functions" guide**
- "By default, any role can run a database function." The page's own SQL to close one:
  `revoke execute on function public.hello_world from public;` and
  `revoke execute on function public.hello_world from anon;`, and to open it to one role:
  `grant execute on function public.hello_world to authenticated;`.
- `security invoker` is the default and the one the page prefers. With
  `security definer` the page says the search path must be set, and shows
  `set search_path = ''` with schema-qualified names.
- A function that returns a table can be called with `supabase.rpc('get_planets')`.

**Supabase, JavaScript reference, "Call a Postgres function"**
- The call is `supabase.rpc('name', { arg: value })` and every example reads
  `{ data, error }`.
- Not stated on that page: what `data` looks like for a table-returning function or for a
  single true/false value. See section 9, "Not verified".

**Supabase, "Hardening the Data API" and "Row Level Security" guides**
- The API's roles are `anon`, `authenticated` and `service_role`.
- "New functions are callable by every role." and "RLS doesn't apply to functions, so
  grant `execute` only to the roles that need to call them."
- With RLS on and no policies, "no data is accessible through the API when using a
  publishable key".
- The secret key works as `service_role`, which bypasses RLS.

**PostgREST documentation (the API layer Supabase runs), "Transactions" and "Functions"**
- "Every request to an API resource runs inside a transaction."
- A function called with POST runs read-write when it is VOLATILE (the kind that may
  change data) and read-only when it is STABLE or IMMUTABLE.
- A function is called with POST to `/rpc/<name>` with its arguments as JSON. A
  table-returning function comes back as a JSON array; a single-value function comes back
  as the bare value.

**PostgreSQL documentation (the "current" pages, which are version 19)**
- Advisory locks: `pg_advisory_xact_lock ( key bigint ) → void`, "Obtains an exclusive
  transaction-level advisory lock, waiting if necessary." Transaction-level locks "are
  automatically released at the end of the transaction, and there is no explicit unlock
  operation." Requests for the same key "will block each other in the expected way."
- `now()` is the time the transaction started; `clock_timestamp()` "returns the actual
  current time".
- `make_interval(... secs double precision)` exists and takes named arguments.

**Chrome's developer blog, "Heavy throttling of chained JS timers beginning in Chrome 88"**
- A hidden page's timers run at most once per second.
- They run only once per minute when all of these hold: the page has been hidden for more
  than 5 minutes, the timer chain count is 5 or more, the page has been silent for at
  least 30 seconds, and WebRTC is not in use.
- This sets two numbers in the design (section 4.5).

**MDN, "Page Visibility API", "pagehide event" and "fetch()"**
- `document.visibilityState` is `"visible"` or `"hidden"`; the `visibilitychange` event
  fires when it changes.
- `pagehide` "is not reliably fired by browsers, especially on mobile".
- Not stated on the fetch page I read: what the `keepalive` option does. The repo already
  uses `keepalive: true` for a goodbye request in three places
  (`lib/call-io-atmee.ts:182`, `lib/attempt-actions.ts:55`,
  `components/tempo/stages/ProspectingWizard.tsx:204`). The design uses it the same way and
  does not depend on it (section 6, "Tab closed").

---

## 3. How a call starts today

There is no limit today, and nothing stops a second tab. The Join button makes no request
of its own.

### 3.1 Steps both paths share

1. **Which call I/O runs.** The server page reads the tester flag and the tester's
   `?callio=` choice (`app/student/simulation/[id]/page.tsx:169` and `:172`) and passes
   `callIOProvider` to the stage (`:305`, `:332`). `testCallIOProvider`
   (`lib/tempo-test-bypass.ts:44`) returns `"split"` or `"split-face"` only when the tester
   flag is on. Everyone else gets the default, `"anam"` (`lib/call-io-provider.ts:34`).
2. **Lobby.** Discovery shows its prep form first, then the lobby
   (`components/tempo/stages/DiscoveryStage.tsx:157-166`). Objections starts in the lobby
   (`lib/tempo-objections.ts:8`).
3. **Lobby wake (split-face only).** When the lobby shows, the stage calls `wakeCallIO`
   (`DiscoveryStage.tsx:142-146`, `ObjectionHandlingStage.tsx:92-96`). For every provider
   but `"split-face"` this does nothing (`lib/call-io-provider.ts:108-110`). For
   `"split-face"` it calls `wakeAtmeeFace` (`lib/call-io-atmee.ts:165-174`), which already
   asks our server for an avatar session. So on that path the first vendor contact happens
   in the lobby, before Join.
4. **Microphone.** The lobby turns the mic on at a click
   (`components/tempo/stages/TempoCallLobby.tsx:89-91`). Join is disabled without it
   (`:230`). `handleJoin` hands the streams to the stage (`:123-133`) and marks them as
   handed off so the lobby does not stop them when it leaves the screen (`:64-72`).
5. **Join.** `handleJoinCall` stores the streams, resumes audio playback and sets the
   phase to `"connecting"` (`DiscoveryStage.tsx:168-176`,
   `ObjectionHandlingStage.tsx:101-110`). No server request.
6. **The call session mounts.** The layout shows the lobby slot only in the `"lobby"`
   phase and the call slot in `"connecting"` and `"active"`
   (`DiscoveryStageLayout.tsx:101`, `:207`, `:213`; `ObjectionHandlingStageLayout.tsx:93`,
   `:221`, `:227`). The stage renders the call session only then
   (`DiscoveryStage.tsx:287-303`, `ObjectionHandlingStage.tsx:211-228`).
7. **The face is chosen.** `VideoFace` for `"split-face"`, `VoiceOnlyFace` for `"split"`,
   else `Avatar` (`DiscoveryCallSession.tsx:82-86`,
   `ObjectionHandlingCallSession.tsx:108-112`). Both call `useTempoCallSession` (`:63`,
   `:89`).
8. **Connect once.** `useTempoCallSession` sets up the voice hook
   (`hooks/useTempoCallSession.ts:115-123`) and connects on mount (`:174-210`): waits for
   the face to be on the page (`:183`), calls `startCall(audioStream)` (`:196`), then
   `onActive()` (`:199`), which moves the stage to `"active"`
   (`DiscoveryStage.tsx:178-180`). Any failure calls `onError` (`:185`, `:190`, `:205`),
   and the stage goes back to the lobby with the message (`DiscoveryStage.tsx:182-187`).
9. **The voice hook starts the call.** It builds the call I/O
   (`hooks/useSimulationVoiceSession.ts:204`) and tells the face which session to prepare
   (`:212`). `startCall` (`:1093`) resumes playback (`:1106`), waits until the face is
   ready (`:1116`), starts the hearing muted (`:1122-1123`) and sends the opening turn
   (`:1138`) to `POST /api/student/call-turn` (`:155`, `:631`).
10. **Every turn** after that is one more `POST /api/student/call-turn`. The route checks
    the signed-in student (`app/api/student/call-turn/route.ts:44`), the student's own
    Tempo attempt (`:73-84`) and, unless the tester flag is on, that the attempt is on that
    stage and the stage is not already scored (`:87-105`), then runs the brain (`:107`).
11. **The call ends.** `handleEndCall` (`useTempoCallSession.ts:282-297`) ends the voice
    session (`:290`; the hook stops the voice, the hearing and the face at
    `useSimulationVoiceSession.ts:1195-1198`), stops the tracks and calls `onEnded`
    (`:294`). The stage saves the call with `completeStage`
    (`DiscoveryStage.tsx:189-232`, `ObjectionHandlingStage.tsx:129-160`). If the page is
    left before that, the unmount cleanup ends the session without saving
    (`useTempoCallSession.ts:309-323`).
12. **A lost connection.** The browser going offline starts a 300-second timer; the face's
    connection closing for good ends the call at once
    (`useSimulationVoiceSession.ts:44-49`, `:959-1012`). Both end it with the reason
    `"connection_lost"`, and the stage saves what there is.

### 3.2 The Anam path (the live one)

- `Avatar` asks our server for a session: `POST /api/student/anam-session` with the
  attempt and the stage (`components/Avatar.tsx:296-300`).
- The route checks the signed-in student (`app/api/student/anam-session/route.ts:50`), the
  stage name (`:68`) and the student's own attempt (`:84-93`), reads the simulation's
  avatar and voice ids (`:95-132`), and asks Anam for a session token with a maximum
  session length taken from the call's timings (`:139-162`). It returns
  `{ sessionToken, avatarId }` (`:194`).
- The browser creates the Anam client with that token (`Avatar.tsx:324`) and streams
  (`:368`). From here hearing, voice and face all run between the browser and Anam
  directly (`lib/call-io-anam.ts:113-114`, `:138`, `:163`, `:167`).
- **So on this path our server is asked twice only: once for the token, then once per
  turn (`call-turn`).** After the token is given, our server cannot stop the Anam session
  itself.

### 3.3 The split paths (testers only today)

All three routes run the same check first, `checkCallIOAccess`
(`lib/server/call-io-access.ts:62-118`): signed in, tester flag on (`:69`), a valid body
(`:73-87`), the student's own Tempo attempt (`:89-101`).

- **Hearing.** The plug asks `POST /api/student/call-hearing-pass`
  (`lib/call-io-deepgram.ts:103`); the route gets a short-lived pass from Deepgram
  (`app/api/student/call-hearing-pass/route.ts:31`, `:42`); the browser opens the
  connection to Deepgram with it (`lib/call-io-deepgram.ts:120`). A reconnect asks for a
  new pass.
- **Voice.** Every reply is one `POST /api/student/call-speech`
  (`lib/call-io-elevenlabs.ts:119`); the route streams the audio back from ElevenLabs
  (`app/api/student/call-speech/route.ts:36`, `:62`).
- **Face (`"split-face"`).** The plug asks `POST /api/student/call-face-session`
  (`lib/call-io-atmee.ts:128`). The route
  (`app/api/student/call-face-session/route.ts`) runs the access check (`:112`), ends a
  session left from before (`:134`), starts the Atmee session (`:140`) and keeps its id in
  a cookie the page cannot read (`:175-181`). The browser joins the room
  (`lib/call-io-atmee.ts:668`). `DELETE` on the same route ends the session (route `:196`,
  `:214`); the plug sends it at the end of the call and when the page closes
  (`lib/call-io-atmee.ts:177-187`, `:682`).
- The turns go through `call-turn`, exactly as on the Anam path.

### 3.4 Also on the vendor's line, outside the student flow

The tester tool `/tester/ai-call` has its own route that asks Anam for a session
(`app/tester/ai-call/api/session/route.ts:85-115`). It does not go through any of the
routes above. See open question 10.

---

## 4. The design

### 4.1 Words

- **Place**: the right to be in one call. A student holds at most one.
- **In line**: the student has asked for a place and none is free.
- **Line**: a named group that shares one limit. Two lines exist: `live` (real students)
  and `test` (any server running with the tester flag on). Why two: the local test server
  and the live site use the same database, and the test asked for here ("limit set to 1,
  two browsers") must not hold up or be held up by the real class. See open question 2.
- **Holder**: a random key the page makes once per page load. It tells "this tab" from
  "another tab or device". It is not a secret and gives no access by itself.

### 4.2 Database

Two tables and two functions, in a new dated file `supabase/<date>-call-places.sql`
(the file you run yourself) and the same statements in `supabase/FULL-SETUP.sql`.

The schema is generic: `stage` is free text with no CHECK, and nothing names a simulation
or a vendor.

```sql
-- =============================================================================
-- The waiting line for live calls. Run once in the Supabase SQL Editor.
-- Safe to run again. It sets no limit: see the statement at the end.
-- =============================================================================

-- One row per line: how many calls may run on it at the same time.
CREATE TABLE IF NOT EXISTS public.call_lines (
  line text PRIMARY KEY,
  place_limit integer NOT NULL
);

-- One row per student who is in a call (admitted_at set) or in line (admitted_at null).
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
```

Columns of `call_places`:

| Column | What it is for |
| --- | --- |
| `line` | Which line the row is on (`live` or `test`). |
| `student_id` | Whose place. `UNIQUE (line, student_id)` is the one-call-per-student rule. |
| `attempt_id`, `stage` | What the place is for. The vendor routes check them. |
| `holder` | The tab that holds it. |
| `is_ready` | The tab was in front when last heard from (see 4.5). |
| `joined_at` | The order in line. Ties break on `id`. |
| `last_seen_at` | The last heartbeat. |
| `admitted_at` | Null while in line; set when the place is given. |
| `expires_at` | The hard maximum; set when the place is given. |

No extra index: the table holds at most one row per student who is in line or in a call,
and the heartbeat changes no indexed column.

**The claim.** One function is the claim, the poll and the heartbeat. Everything from
the lock to the end runs for one caller at a time.

```sql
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
```

**The check the vendor routes and `call-turn` use, which is also a heartbeat** (changed
for Part B, section 11). One statement both checks the place and refreshes
`last_seen_at`: it is an `UPDATE` that only matches a place that is still good, and the
answer is whether it matched. It uses the database's clock, the same one the claim uses.
It was called `has_call_place` in the first version of this note; it is `keep_call_place`
now, because it writes.

```sql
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

-- Only the server may call them.
REVOKE EXECUTE ON FUNCTION public.claim_call_place FROM public;
REVOKE EXECUTE ON FUNCTION public.claim_call_place FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_call_place TO service_role;
REVOKE EXECUTE ON FUNCTION public.keep_call_place FROM public;
REVOKE EXECUTE ON FUNCTION public.keep_call_place FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.keep_call_place TO service_role;

NOTIFY pgrst, 'reload schema';

-- NOT in the file (no numbers in the setup files): you run this yourself.
-- INSERT INTO public.call_lines (line, place_limit) VALUES ('live', <number>), ('test', 1)
-- ON CONFLICT (line) DO UPDATE SET place_limit = EXCLUDED.place_limit;
```

**Giving a place back** needs no function: the server deletes the row where the line, the
student and the holder match. A delete can only lower the count, so it needs no lock.

**How the rules in the function read, in plain words**

- *Who gets in.* A waiting student gets a place when the calls running plus the students
  ahead of them who are at their tab come to less than the limit. With two places free,
  the first and the second in line can both get in, in either order; the third cannot.
  Nobody behind can take a place that someone ahead is owed.
- *First come, first served.* The order is `joined_at`, the moment the student first asked.
  It never changes while the row lives.
- *Pull, not push.* A place is given only inside the student's own request. No background
  job is needed, and a student who has gone is never handed a place.
- *Limit lowered while calls run.* The count of running calls is above the new limit, so
  nobody new gets in until enough calls end. Nobody is cut off.
- *Limit raised.* The next poll from the front of the line gets in.
- *Why an advisory lock and not a table lock.* It serialises the claims without making
  them wait behind the database's own upkeep of the table. The number is an arbitrary
  constant used nowhere else.

**In `supabase/FULL-SETUP.sql`**: the two tables go with the other tables; the two
`ENABLE ROW LEVEL SECURITY` lines go in the RLS block (after line 397); the two `REVOKE`
lines go after the blanket grants (after lines 534-535, next to the existing one for
`student_login_failures` at line 542); the functions and their grants follow; the final
check's list of expected tables (lines 667-685) gains the two names.

### 4.3 Where the limit lives

**Proposed: the `place_limit` column of `call_lines`, one row per line.**

Why:
- Changing it is one statement in the Supabase SQL Editor and takes effect at the very
  next claim. A server setting on Vercel would need a redeploy, which is the wrong thing
  to do in the middle of a class.
- It is read inside the same locked step that counts the calls, so every server instance
  always agrees on the number.
- The `test` line can be 1 while `live` stays at the real number, in the same database.
- It never reaches the browser: the tables are closed to the browser's roles, and the
  route's answer carries only the status and the student's own number in line.

To change it later:
`UPDATE public.call_lines SET place_limit = 12 WHERE line = 'live';`

The alternative (a server-only environment variable passed to the function) is in open
question 1.

The timings are not secrets and are not the limit. They go in code, in one new
client-safe module (section 5), and the server passes them to the function:

| Constant | Value | Meaning |
| --- | --- | --- |
| `CALL_PLACE_POLL_SECONDS` | 5 | How often a waiting page asks. |
| `CALL_PLACE_BEAT_SECONDS` | 15 | How often a page in a call says it is still there. |
| `CALL_PLACE_QUIET_SECONDS` | 30 | Not heard from this long: skipped in line; another tab of the same student may take the row over. |
| `CALL_PLACE_STALE_SECONDS` | 75 | A place in a call not heard from this long is freed. |
| `CALL_PLACE_WAITING_STALE_SECONDS` | 180 | A row in line not heard from this long is removed. |
| `CALL_PLACE_CONNECT_ALLOWANCE_SECONDS` | 180 | Added to the call's longest clock for the hard maximum. |

The hard maximum is the longest `backstop` in `CALL_TIMINGS` (`lib/call-config.ts:70`,
read only, 1,080 seconds for both personas today) plus the allowance: 1,260 seconds, 21
minutes. Taking the longest value keeps the waiting-line code free of any stage-to-persona
table.

### 4.4 Server

**New helper, `lib/server/call-places.ts`** (server only, the one place that talks to the
two tables and the two functions):

- `callLineName()`: `"test"` when the tester flag is on (`isGateBypassEnabled`,
  `lib/tempo-test-bypass.ts:30`), otherwise `"live"`.
- `claimCallPlace({ studentId, attemptId, stage, holder, isReady, isJoin })`: calls
  `claim_call_place` with the timings and returns `{ status, position }`.
- `releaseCallPlace({ studentId, holder })`: deletes the student's row on this line when
  the holder matches.
- `keepCallPlace({ studentId, attemptId, stage })`: calls `keep_call_place`. True when the
  student holds a place for that attempt and stage; the same call refreshes the place, so
  it is a heartbeat too. Any error counts as "no place".

**New route, `app/api/student/call-place/route.ts`**

`POST`: the claim, the poll and the heartbeat.
- Body: `{ attemptId, stage, holder, isReady, isJoin }`.
- Checks: signed-in student (`requireStudentApi`, `lib/api-auth.ts:54`); `attemptId` is a
  UUID; `stage` is a call stage (the existing `isAnamSessionStage`,
  `lib/tempo-anam-config.ts:18`, as `checkCallIOAccess` already does); `holder` is 16 to 64
  letters, digits or dashes; the two flags are true or false.
- It is not behind the tester flag and has no Tempo check: every student uses it.
- Answers:
  - `200 { "status": "active" }`
  - `200 { "status": "waiting", "position": 3 }`
  - `200 { "status": "elsewhere" }`
  - `400 { "error": "Invalid request." }`
  - `404 { "error": "Attempt not found." }` (the function said `refused`)
  - `500 { "error": "Could not check the call line." }` (logged on the server; includes a
    line with no limit set)
- It never returns the limit or how many calls are running.

`DELETE`: give the place back.
- Body: `{ holder }`. Signed-in student. Always `200 { "ok": true }`; deleting nothing is
  not an error.

**Refusing a student with no place** (requirement 6). The message is
`409 { "error": "Your place in the call line has ended. Please join again." }`.

| Route | Where the check goes | Locked? |
| --- | --- | --- |
| `call-hearing-pass`, `call-speech`, `call-face-session` (`POST`) | Inside `checkCallIOAccess` (`lib/server/call-io-access.ts`), after the attempt check at line 101. One change covers all three. | No |
| `call-face-session` (`DELETE`) | **No check.** Ending a vendor session must always work, also after the place is gone. `checkCallIOAccess` gets an option for this, off by default, so a route added later is checked unless it says otherwise. | No |
| `anam-session` | After the attempt check (`app/api/student/anam-session/route.ts:91-93`), before anything is asked of Anam. | **Yes** |
| `call-turn` | Next to the attempt lookup (`app/api/student/call-turn/route.ts:73-84`), run at the same time as it, so a turn waits no longer than today. | **Yes** |

**Does `call-turn` need it? Yes, I recommend it.** Reasons:
- On the Anam path the server is asked only for the token and for each turn (section 3.2).
  Once the token is out, `call-turn` is the only place the server can still say no.
  Without it, a session whose place has been freed (or handed to the next student) can
  carry on answering until Anam's own maximum, and the vendor's limit is passed by one.
- It also makes the rule true for a hand-made request that never touched the line.
- It does not free the vendor's slot by itself. It makes holding a session without a
  place useless; the page's own ending of the call (section 4.6) is what frees the slot.
- Cost: one more small database read per turn, run alongside the lookup that is already
  there. `call-turn` is the live call's brain route, so this is your call (open
  question 5).

The check is by student, attempt and stage, not by tab. See "Known limits" in section 9.

**The check is also a heartbeat** (changed for Part B, section 11). On all five (the three
split routes, `anam-session` and `call-turn`) the one database statement that checks the
place also refreshes it. There is no second round trip, and on `call-turn` the statement
still runs alongside the attempt lookup, so a turn waits no longer than today. A request
that is refused refreshes nothing.

### 4.5 The heartbeat

- The page sends `POST /api/student/call-place` on a timer: every 5 seconds while in
  line, every 15 seconds once it has a place. The first one, at the Join click, has
  `isJoin: true`; the rest have `isJoin: false`.
- `isReady` is true when the tab is in front (`document.visibilityState === "visible"`),
  and always true during a call. When the tab comes back in front, the page asks at once
  instead of waiting for the timer.
- One request at a time; a request with no answer after 10 seconds is dropped and the
  next tick tries again.
- A request that fails (no network, a 500) changes nothing on the page's side. Only a
  clear answer from the server does.
- The timer is not the only heartbeat (changed for Part B, section 11). Every turn of the
  call (`call-turn`) and every request to a vendor route (the token, each reply's speech,
  each hearing pass, the face session) refreshes the place in the same statement that
  checks it. Browsers slow the timers of a background tab; a call that is being spoken in
  keeps its place through its own turns, whatever the timer does.

Why 75 seconds for a place in a call: Chrome can slow a hidden page's timers to once per
minute when the page has been hidden for more than 5 minutes, has been silent for 30
seconds and uses no WebRTC (section 2). The Anam and the split-face calls use WebRTC, so
they keep their 15-second beat. The voice-only split call does not, so its beat can drop
to once a minute while the student is in another tab and nobody is speaking. 75 seconds
survives that. A closed tab that could not say goodbye therefore frees its place 75
seconds after its last beat, which is 60 to 75 seconds after it closed: "about a minute".
If you want it tighter, 45 seconds is safe for the two WebRTC paths only (open
question 12).

Why 180 seconds for a row in line: a waiting page left in a background tab is slowed to
one request per minute. 180 seconds lets it miss two and keep its turn.

Why a waiting tab that is not in front is skipped: see 4.6 and open question 4.

### 4.6 The browser

**New hook, `hooks/useCallPlace.ts`**, used by the two stage components (neither is
locked). It owns the timer, the holder key, the requests and the goodbye.

```ts
type CallPlaceView =
  | { status: "idle" }
  | { status: "joining" }
  | { status: "waiting"; position: number; isUnreachable: boolean }
  | { status: "elsewhere" }
  | { status: "active" }
  | { status: "lost" }     // had a place in a call; the server says it is gone
  | { status: "failed" };  // the first check failed

useCallPlace({ attemptId, stage }): { view: CallPlaceView; join(): void; leave(): void }
```

- `join()` sends the first claim. `leave()` stops the timer and sends the `DELETE`.
- When the page is closed or left (`pagehide`), and when the stage component unmounts, it
  sends the `DELETE` with `keepalive`.
- The holder key is made once per page load with the browser's own random id function
  and kept in memory. A reload is a new key.

**The two stage components** (`DiscoveryStage.tsx`, `ObjectionHandlingStage.tsx`):

- `handleJoinCall` does what it does today (keeps the streams, resumes audio playback at
  the click) but calls `place.join()` instead of setting the phase to `"connecting"`.
- When the view becomes `active` while the lobby phase is showing, the stage sets the
  phase to `"connecting"`. From here the call starts exactly as today. No new phase is
  added; `DiscoveryPhase` and `ObjectionHandlingPhase` do not change.
- While the view is `joining`, `waiting` or `elsewhere`, the lobby slot shows the waiting
  screen instead of the lobby.
- "Leave the line" and "Back to the lobby": `place.leave()`, stop the held mic and camera
  tracks, show the lobby again.
- `handleCallEnded` and `handleCallError` also call `place.leave()`.
- View `failed`: back to the lobby with the message under Join.
- View `lost` during a call: see "Place lost mid-call" below.
- The microphone stays on while the student waits, as it does today between Join and the
  call. Nothing is sent anywhere while waiting. See "Not verified" in section 9 for what
  a long wait might do to audio playback.
- The lobby wake (`DiscoveryStage.tsx:142-146`, `ObjectionHandlingStage.tsx:92-96`) can no
  longer do its job: it asks for an avatar session before the student holds a place, and
  the route will now refuse that. See open question 8.

**New component, `components/call/CallWaitingRoom.tsx`**: the waiting screen and the
"another tab" screen. Generic: it takes the view and two callbacks, and names no stage or
persona. It reuses the lobby's look; no new dependency.

**Place lost mid-call.** Rare (section 6), but the call must end cleanly, not hang. Two
ways:

- **A (recommended).** `useTempoCallSession` gets one optional input, `isPlaceLost`. When
  it turns true during a call, the hook ends the call once with the existing reason
  `"connection_lost"`, so the stage saves what there is, exactly as a lost connection
  does today. Before the call is active, it reports the error and the student returns to
  the lobby. The two call session components pass the input through. This needs three
  locked files: `hooks/useTempoCallSession.ts`, `DiscoveryCallSession.tsx`,
  `ObjectionHandlingCallSession.tsx`.
- **B (no locked client file).** The stage removes the call session from the page. The
  existing unmount cleanup ends the session (`useTempoCallSession.ts:309-323`), the
  student is back in the lobby with a message, and the part of the call already done is
  **not saved**.

### 4.7 The exact words a student sees

Waiting screen:

- Heading: **You're in line for your call**
- While the first check runs: `Checking the call line…`
- First in line: `All call lines are busy. You're next.`
- Further back: `All call lines are busy. You are number {n} in line.`
- Under it: `Keep this tab open and in front. Your call starts by itself when it's your turn.`
- While the line cannot be reached (replaces the line with the number):
  `We can't reach the call line. Trying again…`
- Button: `Leave the line`

Another tab or device:

- Heading: **You already have a call open**
- Text: `You're in a call, or in line for one, in another tab or on another device. Finish or close it there. This page checks again by itself.`
- Button: `Back to the lobby`

In the lobby, under Join:

- The first check failed: `We couldn't check the call line. Please try again.`
- The place ended before the call was up: `Your place in the call line has ended. Please join again.`

Place lost during a call (way A): no new words. The call ends as a lost connection does
today.

---

## 5. Files

### 5.1 To add

| File | What |
| --- | --- |
| `supabase/<date>-call-places.sql` | The SQL in 4.2, for you to run. (`supabase/` is ask-first.) |
| `lib/call-place.ts` | Client-safe: the timing constants, the reply and view types, and the pure "what does this answer mean for the page" function. |
| `lib/server/call-places.ts` | Server only: the helper in 4.4. |
| `app/api/student/call-place/route.ts` | `POST` and `DELETE`. |
| `hooks/useCallPlace.ts` | The hook in 4.6. |
| `components/call/CallWaitingRoom.tsx` | The waiting screen. |
| `tests/call-places-setup.test.ts` | Tables, RLS, grants (section 7). |
| `tests/call-places-claim.test.ts` | The claim's rules. |
| `tests/call-place-route.test.ts` | The new route. |
| `tests/call-place-hook.test.ts` | The hook. |

### 5.2 To change

**LOCKED** means the file is on the edit-deny list in `.claude/settings.local.json` and
must be unlocked for Part B. **Ask-first** means a permission prompt.

| File | Change | Lock |
| --- | --- | --- |
| `app/api/student/anam-session/route.ts` | Refuse without a place (requirement 6). | **LOCKED** |
| `app/api/student/call-turn/route.ts` | Refuse without a place (recommended, question 5). | **LOCKED** |
| `hooks/useTempoCallSession.ts` | The `isPlaceLost` input (way A, question 6). | **LOCKED** |
| `components/tempo/stages/DiscoveryCallSession.tsx` | Pass `isPlaceLost` through (way A). | **LOCKED** |
| `components/tempo/stages/ObjectionHandlingCallSession.tsx` | Pass `isPlaceLost` through (way A). | **LOCKED** |
| `lib/call-io-provider.ts` | Remove `wakeCallIO`, only if the lobby wake goes (question 8). | **LOCKED** |
| `supabase/FULL-SETUP.sql` | The same tables, functions and grants; the final check's table list. | Ask-first |
| `lib/server/call-io-access.ts` | The place check, with the option that lets `DELETE` through. | No |
| `app/api/student/call-face-session/route.ts` | Its `DELETE` uses that option. | No |
| `components/tempo/stages/DiscoveryStage.tsx` | Join through the line; the waiting screen; give the place back; the wake effect. | No |
| `components/tempo/stages/ObjectionHandlingStage.tsx` | The same. | No |
| `lib/call-io-atmee.ts` | Remove `wakeAtmeeFace` and what only it uses, only if the lobby wake goes. | No |
| `tests/anam-session-route.test.ts`, `tests/call-turn-route.test.ts`, `tests/call-io-routes.test.ts`, `tests/call-face-session-route.test.ts`, `tests/tempo-call-session-hook.test.ts` | The new refusals and the new input. | No |
| `tests/call-io-atmee.test.ts`, `tests/call-io-split.test.ts` | Only if the lobby wake goes. | No |
| `docs/tempo-test-bypass.md` | How to test the line with a limit of 1. | No |

Read but not changed: `lib/call-config.ts` (the call's clocks), `lib/api-auth.ts`,
`lib/tempo-test-bypass.ts`, `lib/tempo-anam-config.ts`.

Not touched at all: `lib/call-io.ts`, `lib/call-io-anam.ts`,
`hooks/useSimulationVoiceSession.ts`, `components/Avatar.tsx`,
`components/call/CallLayout.tsx`, `TempoCallSessionShell.tsx`, the call brain, the
rubric, the scores, Negotiation.

**The smallest unlock that meets the written requirements** is one file:
`anam-session/route.ts`. The other five are my recommendations; each has an open question.

---

## 6. What happens when things go wrong

| Case | What happens |
| --- | --- |
| **Tab closed (in a call)** | The page sends the goodbye as it closes and the place is free at once. If the goodbye does not arrive, the beats stop and the place is freed 60 to 75 seconds after the tab closed (75 after its last beat), at the next claim by anyone. A vendor route asked after that time already treats the place as gone. |
| **Tab closed (in line)** | The same goodbye. If it does not arrive, the row is skipped after 30 seconds (it no longer counts as ahead of anyone) and removed after 180. |
| **Browser crash, laptop lid closed** | No goodbye. The same timers as above. On waking, the page asks at once: a student in line whose row was removed joins again at the back. |
| **Network drop mid-call, short (under 75 s)** | Beats fail, the page does nothing, the place is kept. The call's own lost-connection rules run as today. |
| **Network drop mid-call, long** | The place is freed and may go to the next student. When the network is back the page's next beat asks again: with a place free and nobody in line it gets one and the call carries on; otherwise the server answers "in line", the page gives the row back and the call ends (way A: saved as a lost connection). This is stricter than today's 300-second rule. Open question 7. |
| **Two tabs, or a second device** | The second one gets "You already have a call open" and no call. It checks again every 5 seconds. If the first one has been silent for 30 seconds (it crashed), the second takes the row over and keeps the first one's turn or place; the first, if it comes back, gets the "another tab" answer and its call ends. |
| **Reload** | The page says goodbye as it unloads. After the reload the student presses Join again and joins at the back. Open question 11. |
| **Server error while claiming, at Join** | Nothing was taken. Back to the lobby: "We couldn't check the call line. Please try again." |
| **Server error while in line** | The number is replaced by "We can't reach the call line. Trying again…" and the page keeps asking. The turn is kept for 180 seconds. |
| **Server error on a beat in a call** | Ignored; the next beat tries again. The place survives 75 seconds of this. |
| **The claim fails halfway inside the database** | It is one transaction: all of it happens or none of it. The lock is released either way. |
| **Student leaves the line** | "Leave the line" removes the row at once and stops the mic. Everyone behind moves up at their next check. |
| **Limit lowered while calls are running** | Nobody is cut off. Nobody new gets in until the running calls fall below the new number. |
| **Limit raised** | The front of the line gets in at its next check, within 5 seconds. |
| **No limit set for the line** | Every claim fails with the generic error and nobody can start a call. Fail closed. Open question 3. |
| **The call runs past its maximum** | It should not: the brain's own stop is at 18 minutes and the place lasts 21. If it does, the place is freed and the next beat treats it like the long network drop above. |
| **A vendor route is asked without a place** | `409`, and nothing is asked of the vendor. Ending a face session (`DELETE`) is always allowed. |
| **Code deployed before the SQL is run** | The functions do not exist, every claim fails, nobody can start a call. The SQL must go first (section 8). |

---

## 7. Tests to add

All run in the local test setup (`npm test`); nothing leaves the machine.

**`tests/call-places-setup.test.ts`** (the in-memory Postgres harness, `FULL-SETUP.sql`
run twice, as `tests/security-setup.test.ts` does)
- Both tables exist; RLS is on; `anon` and `authenticated` have no privilege on either.
- `anon` and `authenticated` cannot execute either function; `service_role` can.
- The dated file on a database set up before it: same result; running it twice is fine.
- Neither file sets a limit.

**`tests/call-places-claim.test.ts`** (the same harness, calling the functions directly;
time is moved by editing `last_seen_at` and `expires_at`)
- Limit 2, four students: two `active`, then `waiting` 1 and `waiting` 2.
- One place freed: the second in line is not let in ahead of the first.
- Two places freed: the second in line gets in even before the first has asked.
- A waiting student who is not ready is skipped, keeps `joined_at`, and gets in when
  ready again.
- A waiting student silent for more than the quiet time no longer counts as ahead.
- The same student from another holder: `elsewhere`, and the row is unchanged.
- The other holder silent past the quiet time: taken over, `joined_at` kept.
- A place in a call past the stale time is removed; so is one past `expires_at`; so is a
  waiting row past its own stale time.
- A join on a place already held starts `expires_at` again; a beat does not.
- Limit lowered below the running calls: nobody removed, nobody admitted.
- Limit raised: the front gets in.
- No row for the line: the function raises.
- An attempt that is not the student's: `refused`, no row written.
- `live` and `test` do not see each other's rows or limits.
- `keep_call_place`: true for a fresh admitted place; false when waiting, stale, expired,
  for another attempt, another stage or another line.
- `keep_call_place` as a heartbeat: a true answer moves `last_seen_at` forward; a false
  answer changes nothing; a place kept only by it is not swept; it never brings back a
  place that is already stale or expired.

**`tests/call-place-route.test.ts`** (the helper mocked)
- Signed out: 401. Bad body, bad UUID, unknown stage, bad holder: 400.
- Each status is passed on; `position` only with `waiting`.
- The answer never contains the limit or a count of calls.
- A helper error: 500 with the generic message and nothing else.
- Works with the tester flag off; the line is `test` with it on and `live` with it off.
- `DELETE` removes only the caller's own row for that holder and answers 200 either way.

**Existing route tests, updated**
- `anam-session`: no place gives 409 and Anam is never asked; with a place, the request
  to Anam is byte for byte what it is today.
- `call-turn`: no place gives 409 and the brain is never run; with a place, unchanged.
- The three split routes: no place gives 409 and the vendor is never asked; the face
  route's `DELETE` works without a place.
- The heartbeat: each of the five asks for the place exactly once per request, with the
  student, the attempt and the stage; `call-turn` and the split routes ask before the
  attempt lookup has answered (so nothing is added to a turn); the face route's `DELETE`
  never asks.

**`tests/call-place-hook.test.ts`** (the small React stand-in the hook tests already use,
fake timers, a fake `fetch`)
- Join, then a check every 5 seconds while waiting, then every 15 once active.
- A hidden tab sends `isReady: false`; coming back in front asks at once.
- `elsewhere` keeps asking; `leave()` sends the `DELETE` and stops the timer.
- `pagehide` sends the `DELETE` with `keepalive`.
- A failed request while waiting sets `isUnreachable` and keeps asking.
- During a call: a failed request changes nothing; a clear "not active" gives `lost`.
- Never two requests at once.

**`tests/tempo-call-session-hook.test.ts`** (way A)
- `isPlaceLost` during a call ends it once with `"connection_lost"`; before the call is
  active it reports the error and ends nothing twice.

**What these tests cannot prove**
- Two claims truly at the same moment. The test database has one connection, so the lock
  is never contended there. The rule is proved one step at a time; the lock itself is
  Postgres's.
- The call from the server to Supabase over the network.
- Browser behaviour: slowed timers in a hidden tab, the goodbye on closing, audio after a
  long wait.

These are on the manual checklist for Part B: limit 1 on the `test` line, two students in
two browsers; then close a tab without ending; then a second tab for the same student;
then a call left in a background tab for more than six minutes.

---

## 8. Going live, in order

1. Run `supabase/<date>-call-places.sql` in the Supabase SQL Editor.
2. Set the limits (the statement at the end of 4.2).
3. Only then deploy the code. The other order stops every call until step 1 and 2 are done.

To look at the line at any time (read only):

```sql
SELECT line,
       count(*) FILTER (WHERE admitted_at IS NOT NULL) AS in_call,
       count(*) FILTER (WHERE admitted_at IS NULL)     AS in_line
FROM public.call_places
GROUP BY line;
```

Load, so it is no surprise: with 100 students and a limit of 15, a full line is about 17
checks a second from the waiting pages plus 1 a second from the calls, roughly 65,000
requests in an hour. Each is one short database call. See open question 14.

---

## 9. Open questions, and what I am unsure about

### Questions for you

Answered on 2026-12-27: the recommendations were accepted as a whole. Section 10 lists
what that means for each question. The questions are kept here as they were asked.

1. **Where the limit lives.** A row in `call_lines` (recommended: instant to change, no
   redeploy during a class) or a server-only environment variable (no second table, but a
   change needs a redeploy)?
2. **Two lines, `live` and `test`.** Recommended, so a local test with a limit of 1 can
   never hold up the class. The cost: test calls are not counted against the live limit,
   although they do use the vendor's slots if the test server uses the same vendor
   account. Is it the same account? If so, should the live limit sit one or two below the
   vendor's number?
3. **No limit set.** Fail closed (nobody can start a call; recommended, with step 2 of
   section 8 as the guard) or fail open (no limit at all)?
4. **Entering by itself.** The call is graded and its clock starts at once. I propose a
   place is only given while the tab is in front, so a call never starts for a student
   who is looking at another tab; such a student keeps their turn and gets in when they
   come back, and others are not held up meanwhile. Is that right? Or should it be a
   button ("It's your turn. Start call") instead of starting by itself? Should the tab
   title or a sound tell a student in another tab that it is their turn?
5. **`call-turn`.** Add the place check (recommended, section 4.4) and unlock the route,
   or leave the brain route alone and accept that an Anam session without a place can run
   on until its own maximum?
6. **Place lost during a call.** Way A (three locked files; the call is saved as a lost
   connection) or way B (no locked client file; the student is back in the lobby and the
   part already done is not saved)?
7. **A long network drop.** Today a call survives up to 300 seconds offline. With "freed
   within about a minute", a drop longer than 75 seconds while the line is full ends the
   call. Is that the rule you want? The only alternative I see is a longer time for
   places in a call, which breaks the one-minute requirement.
8. **The lobby wake for split-face.** It cannot run before the student holds a place. I
   propose removing it (the avatar then wakes after the place is given, inside the
   existing 90-second wait at Join, and that time counts against the place). This needs
   `lib/call-io-provider.ts` unlocked. Or keep the code and let its request be refused
   harmlessly?
9. **The Atmee session id.** You said it moves from the cookie to the database when the
   waiting line is built. It is not in this design, because it raises a second question:
   after a crash our place is freed in about a minute, but the vendor's session may live
   longer and still use a slot, so the next student could be let in while the vendor is
   still full. To end such a session from the server, the id must be in the database and
   something must act on freed rows. Do you want that in Part B, or as its own step once
   Atmee has said how long an abandoned session lives? The same question applies to Anam.
10. **The tester tool `/tester/ai-call`.** Its own route asks Anam for sessions outside
    the line (section 3.4). Leave it outside (and do not use it during a class), or put it
    on the `test` line?
11. **After a reload or a failed connection.** The student joins again at the back
    (proposed: simplest, and they get a full new call). Or should they keep their turn
    for a short time?
12. **The timings** in 4.3: 5, 15, 30, 75, 180 seconds and 21 minutes. Any you want
    different? 75 could be 45 if the voice-only split call does not matter.
13. **How strict the claim is.** The claim checks that the attempt is the student's own.
    It does not check that the attempt is on that stage or that the stage is unscored, as
    `call-turn` does (`route.ts:87-105`). A student could therefore hold one place for a
    stage they cannot call in, for up to 21 minutes at a time. Add those checks to the
    claim, or leave it for the rate-limit step?
14. **The request volume** in section 8. Fine, or should pages far back in line ask less
    often?
15. **The numbers.** What is the limit on Anam today? The repo does not say. Does either
    vendor count a session that is warming up, or one that has just ended, against the
    limit?
16. **The words** in 4.7. Any you want changed?

### Not verified

- **The SQL has not been run.** Part B's tests will be its first run.
- **The shape of `data` from `supabase.rpc`.** The JavaScript reference does not state it
  for a table-returning or a true/false function. PostgREST's own page says a JSON array
  and a bare value. Part B reads both defensively; the first call against Supabase proves
  it.
- **The Postgres version of the live project.** The pages I read are for the current
  version. The functions used (`pg_advisory_xact_lock`, `clock_timestamp`,
  `make_interval` with a named argument) are long-standing, but I did not check them
  against the project's version.
- **`keepalive`.** Not described on the page I read; used as the repo already uses it.
  The design does not rely on it.
- **`pagehide`.** MDN says it is not reliable, especially on phones. The stale timers
  cover it.
- **Slowed timers.** Checked for Chrome only. Safari and Firefox were not checked.
- **Audio after a long wait.** The call's audio is unlocked by the Join click. Whether a
  browser (Safari above all) still lets the call's sound and video start by themselves
  after many minutes in line is not something I can confirm from here. If it does not, the
  button in question 4 is the fix.
- **A page restored from the browser's back-forward cache** after it said goodbye. Not
  designed for; the next check would put it at the back of the line.

### Known limits of this design

- **One vendor session per place is not enforced.** The vendor routes check that the
  student holds a place for that attempt and stage. A hand-made request from the same
  signed-in student could ask for a second session under the same place. The pages never
  do this. Closing it means counting session starts per place, which belongs with the
  rate limits.
- **A student can re-join forever.** Each join starts a new 21-minute maximum. One
  student still holds only one place. Also for the rate-limit step.
- **The position can go up by one** when a student ahead comes back to their tab.
- **The line is fair by arrival, not by need.** There is no priority for a student whose
  call broke.

---

## 10. Decisions (accepted 2026-12-27)

The recommended answers were accepted as a whole. Where a question carried a clear
recommendation, that is the decision. Where it did not, the design as written in
sections 4 to 6 stands, and the row says so, because a blanket yes cannot be read as a
choice there.

| # | Decision | Basis |
| --- | --- | --- |
| 1 | The limit is the `place_limit` column of `call_lines`, one row per line. | Recommended |
| 2 | Two lines, `live` and `test`. | Recommended |
| 3 | No limit set for a line: fail closed. | Recommended |
| 4 | A place is given only while the tab is in front. The call starts by itself. No button, no tab title change, no sound. | Proposed; the last three are the design as written |
| 5 | `call-turn` refuses a student with no place. The check runs alongside the attempt lookup. | Recommended |
| 6 | Way A: a place lost during a call ends it once with `"connection_lost"`, and the stage saves what there is. | Recommended |
| 7 | A place in a call is freed after 75 seconds of silence, so a longer network drop while the line is full ends the call. | The design as written |
| 8 | The lobby wake is removed (`wakeCallIO`, `wakeAtmeeFace` and what only they use). | Proposed |
| 9 | The Atmee session id stays in its cookie in Part B. Moving it to the database, and ending abandoned vendor sessions from the server, is its own later step. | The design as written; no recommendation was given |
| 10 | The tester tool `/tester/ai-call` stays outside the line. | The design as written; no recommendation was given |
| 11 | After a reload or a failed connection the student joins again at the back. | Proposed |
| 12 | Timings as in 4.3: 5, 15, 30, 75 and 180 seconds, and 21 minutes. | Proposed |
| 13 | The claim checks only that the attempt is the student's own. The stage and score checks wait for the rate-limit step. | The design as written; no recommendation was given |
| 14 | Every waiting page asks every 5 seconds, wherever it is in line. | The design as written |
| 16 | The words in 4.7 as written. | The design as written |

Rows 9, 10 and 13 are the ones to say no to if they are not what you meant.

**Not settled by the acceptance, because they are facts only you have.** Neither blocks
building Part B; both are needed before the limit is set for the class (section 8,
step 2).

- Question 2: does the test server use the same vendor account as the live site? If it
  does, test calls use the same vendor slots and the live limit should sit one or two
  below the vendor's number.
- Question 15: the limit on Anam today, and whether either vendor counts a session that
  is warming up or has just ended.

**What Part B needs before it can start**

- All six locked files unlocked. With decisions 5, 6 and 8 the five that were only
  recommended are now needed too:
  - `app/api/student/anam-session/route.ts`
  - `app/api/student/call-turn/route.ts`
  - `hooks/useTempoCallSession.ts`
  - `components/tempo/stages/DiscoveryCallSession.tsx`
  - `components/tempo/stages/ObjectionHandlingCallSession.tsx`
  - `lib/call-io-provider.ts`
- A yes to the permission prompt for `supabase/` (the new dated SQL file and
  `FULL-SETUP.sql`).
- The go-ahead for Part B itself. Part A's prompt said to stop after this note, so
  nothing has been built.

---

## 11. One change made with the go-ahead for Part B

**The place check is also a heartbeat.** The check on `call-turn` and on the vendor routes
(`anam-session`, `call-hearing-pass`, `call-speech`, `call-face-session` `POST`) refreshes
`last_seen_at` in the same single database statement that checks the place.

- Why: browsers slow timers in background tabs, and a live call must not lose its place
  because of that.
- How: the read-only `has_call_place` became `keep_call_place`, an `UPDATE` that matches
  only a place that is still good and answers whether it matched (section 4.2). One
  statement, one round trip, the same as the check alone would have cost.
- `call-turn` still runs it alongside the attempt lookup, so a turn waits no longer than
  today.
- What it does not do: it never brings back a place that is already stale or expired, it
  never gives a place, and a refused request refreshes nothing. The page's own timer
  (section 4.5) stays, because a student who is silent for a while makes no turns.
- Sections 4.2, 4.4, 4.5 and 7 are updated in place.

---

## 12. As built (Part B, 2026-12-27)

Part B is built as sections 4 to 7 describe, with the decisions in section 10 and the
change in section 11. Nothing is committed and no SQL has been run on the live database.

### What differs from the design, and why

1. **The order of arrival is made strict inside the claim.** The design ordered the line
   by `joined_at` and broke ties on the row's random id. The local test database's clock
   ticks in milliseconds, two students joined in the same tick, and the tie fell back to a
   random order: two tests failed on it. The claim now gives each new row a `joined_at`
   that is later than every row already on the line (the later of "now" and "the latest
   so far plus one microsecond"). Claims run one at a time, so the order of arrival is
   exact whatever the clock's resolution. Section 4.2's SQL is updated in place.
2. **`has_call_place` is `keep_call_place`** (helper: `keepCallPlace`), because it now
   writes (section 11).
3. **On the three split routes the place check runs alongside the attempt lookup, not
   after it.** The design said "after the attempt check". The answers come in the same
   order (404 for the attempt first, then 409 for the place), but a reply's speech request
   now waits for one round trip, not two. `anam-session` checks after the attempt, as
   designed; `call-turn` checks alongside, as designed.
4. **`FULL-SETUP.sql`'s final check lists the two new tables, and one more test file
   changed for it.** Adding them changes the number that
   `tests/data-room-integrity.test.ts` expects (17 to 19). That test was not on the list of
   files for Part B, so the list and the number were left alone at first and changed
   together once approved (2026-12-27). After running `FULL-SETUP.sql` on a new project,
   `expected_tables_present` now reads 19.
5. **The waiting screen takes one callback, not two**: "Leave the line" and "Back to the
   lobby" do the same thing. **While the first check runs it shows only "Checking the call
   line…"**, with no heading and no button: most students get a place at once, and a
   heading saying they are in line would flash by for nothing.
6. **`handleCallActive` in the two stage components only moves a call that is still
   connecting to active.** Without it, a call sent back to the lobby (its place ended
   while it was connecting) could be marked active by the connect that was still finishing.
7. **The tab's key** is 32 hex characters from the browser's random number function
   (`crypto.getRandomValues`), which every browser offers; the random id function the
   design named is missing in some older ones.
8. **`lib/call-place.ts` also holds the exact words and `isInCallLine`**, so the words can
   be tested letter for letter and the two stage components share one rule for when the
   waiting screen shows.

### What the waiting-line code names

No simulation and no vendor of its own. Two imports carry such names, both as section 4.4
said: the tester flag's reader (`isGateBypassEnabled`, in `lib/tempo-test-bypass.ts`) for
the line's name, and the call-stage check (`isAnamSessionStage`, in
`lib/tempo-anam-config.ts`) in the new route. The stage check can become a plain-name
check in one line if you prefer no such import there.

### Tests

- New: `tests/call-places-setup.test.ts` (9), `tests/call-places-claim.test.ts` (34),
  `tests/call-place-route.test.ts` (24), `tests/call-place-hook.test.ts` (35).
- Updated: the five route and hook tests in section 7, and the two tests that covered the
  lobby wake (their wake cases are gone with the code).
- The claim tests run the real helper against the real SQL in the local database. They
  write no row to the students table: that connection skips foreign-key checks, so the
  attempts and places point at student ids that exist nowhere. The foreign keys' own
  behaviour (a place removed with its student or attempt) is therefore not tested.
- 61 deliberate breaks, one rule at a time, were each caught by a test and then undone.
- No test covers the two stage components' wiring (the repo has no component tests); the
  manual checklist does.

### Outside this task (not changed)

- `docs/call-io-atmee-design.md` still describes the lobby wake, which is gone.
- `docs/new-supabase-project-setup.md` says the final check shows 15 tables; it now shows 19.
- The header comments of `call-hearing-pass/route.ts` and `call-speech/route.ts` list the
  shared checks without the place check. Those two files needed no code change, so they
  were left alone; the shared check's own file describes it.
